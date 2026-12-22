// Functions that run inside the page, written as ordinary functions here and sent along as source (withLib) with every
// script that needs them. They may use each other and nothing else from this file: no imports, no constants from outside.

/** What a React app holds for a controlled field (its props), or null when React does not control it. */
function appValue(el) {
  const k = el && Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  const v = k && el[k].value;
  return typeof v === 'string' ? v : null;
}

function cssPath(el) {
  const parts = [];
  for (; el && el.nodeType === 1; el = el.parentElement) {
    if (el.id && el.ownerDocument.querySelectorAll('#' + CSS.escape(el.id)).length === 1) { parts.unshift('#' + CSS.escape(el.id)); break; }
    let s = el.localName;
    const p = el.parentElement;
    if (p) { const same = [...p.children].filter((c) => c.localName === el.localName); if (same.length > 1) s += ':nth-of-type(' + (same.indexOf(el) + 1) + ')'; }
    parts.unshift(s);
  }
  return parts.join(' > ');
}

function brief(el) { return '<' + el.localName + (el.id ? '#' + el.id : '') + (el.classList.length ? '.' + [...el.classList].slice(0, 3).join('.') : '') + '>'; }
function clean(s, n) { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; }
function shown(el) { return el.checkVisibility ? el.checkVisibility({ visibilityProperty: true }) : el.getClientRects().length > 0; }
function isFrame(el) { return /^i?frame$/.test(el.localName || ''); }
/** An element as a person would name it: its label, its words, its placeholder. */
function nameOf(el) {
  const by = (el.getAttribute('aria-labelledby') || '').split(' ').map((i) => i && el.ownerDocument.getElementById(i)?.textContent || '').join(' ');
  return clean(el.getAttribute('aria-label') || by || (el.labels && el.labels[0] && el.labels[0].innerText) || el.innerText || el.placeholder || el.title || el.name || '', 60);
}

// ---- finding ---------------------------------------------------------------------------------------------------
/** Selectors as agents write them: CSS, plus text=Save, button:has-text("Save") and "form >> nth=1" chains. A chain
 *  steps into a frame: in "iframe[title=Pay] >> #card" the part after >> is looked for inside that frame's page. */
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
function pick(sel) { const all = findAll(sel); return all.find(shown) || all[0] || null; }

/** Elements containing the text (case-insensitive; a quoted text= is an exact match), innermost and visible first:
 *  the button, not the form around it. textContent is used to find them because innerText would lay out every node.
 *  textContent runs neighbouring elements together ("Ada10:32Hello") where a snapshot shows them apart
 *  ("Ada 10:32 Hello"), so text is compared with its spaces taken out; a label read out for the element counts too. */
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

/** The shortest selector that names this one frame among its page's frames. */
function frameSel(f) {
  const attr = (n) => f.getAttribute(n) && 'iframe[' + n + '=' + JSON.stringify(f.getAttribute(n)) + ']';
  let part = ''; try { const u = new URL(f.src); part = u.pathname.split('/').filter(Boolean).pop() || u.hostname; } catch {}
  for (const s of [f.id && '#' + CSS.escape(f.id), attr('name'), attr('title'), part && 'iframe[src*=' + JSON.stringify(part) + ']']) {
    try { if (s && f.ownerDocument.querySelectorAll(s).length === 1) return s; } catch {}
  }
  return 'iframe >> nth=' + [...f.ownerDocument.querySelectorAll('iframe, frame')].indexOf(f);
}
/** The way to a frame from the outermost page script can reach. */
function framePath(f) {
  let path = frameSel(f);
  for (;;) { try { f = f.ownerDocument.defaultView.frameElement; } catch { f = null; } if (!f) return path; path = frameSel(f) + ' >> ' + path; }
}
/** Where a selector that matches nothing in the page does match: inside which of its frames, and how often. */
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

// ---- aiming ----------------------------------------------------------------------------------------------------
/** What a click at (x, y) of el's own page would land on instead of el: { cover }. Else { x, y, top }: the point in the
 *  outermost page script can reach from here, and whether that is the tab's own page. Every <iframe> on the way out has
 *  to be free at that point too. */
function hitTest(el, x, y) {
  const doc = el.ownerDocument, hit = doc.elementFromPoint(x, y);
  if (!hit) return { cover: 'nothing (outside the viewport)' };
  const within = (a, b) => { for (let n = a; n; n = n.parentNode || n.host) if (n === b) return true; return false; };
  // A label over its own checkbox is not in the way: clicking it is clicking the checkbox.
  if (!within(hit, el) && !within(el, hit) && hit.closest('label')?.control !== el) return { cover: brief(hit) };
  const win = doc.defaultView;
  let frame = null; try { frame = win.frameElement; } catch {}
  return frame ? hitThrough(frame, x, y) : { x, y, top: win.parent === win };
}
/** The same for a point of the page inside the <iframe> `frame`. */
function hitThrough(frame, x, y) {
  const r = frame.getBoundingClientRect(), k = frame.offsetWidth ? r.width / frame.offsetWidth : 1;
  const cs = frame.ownerDocument.defaultView.getComputedStyle(frame);
  return hitTest(frame, r.left + (frame.clientLeft + parseFloat(cs.paddingLeft) + x) * k, r.top + (frame.clientTop + parseFloat(cs.paddingTop) + y) * k);
}
/** Where to click el: its centre, or if something covers that, another part of it that is free. { hidden } when it has
 *  no box on the page. */
function aim(el) {
  const r = [...el.getClientRects()].find((r) => r.width * r.height > 1);
  if (!r) return { hidden: true };
  let first = null;
  for (const [fx, fy] of [[.5, .5], [.25, .5], [.75, .5], [.5, .25], [.5, .75]]) {
    const at = hitTest(el, r.left + r.width * fx, r.top + r.height * fy);
    if (!at.cover) return at;
    first ||= at;
  }
  return first;
}
/** The outermost page script can reach from el: the tab's own, or that of the nearest frame from another origin. */
function outermost(el) {
  let win = el ? el.ownerDocument.defaultView : window;
  for (;;) { let f = null; try { f = win?.frameElement; } catch {} if (!f) return win; win = f.ownerDocument.defaultView; }
}

// ---- fields and controls ---------------------------------------------------------------------------------------
/** The focused element, looked for inside shadow roots and frames of the same site. */
function deepActive(doc) {
  let a = (doc || document).activeElement;
  for (;;) {
    const inner = a?.shadowRoot?.activeElement || (a && isFrame(a) && a.contentDocument?.activeElement);
    if (!inner) return a;
    a = inner;
  }
}
/** The visible fields that take text in a page or an element, as "selector (label)": what to use instead of this one. */
function fields(root, max) {
  const doc = root.ownerDocument || root;
  const css = 'textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]):not([type=reset]):not([type=file]):not([type=image])';
  return [...root.querySelectorAll(css)].filter((e) => shown(e) && !e.disabled && !e.readOnly).slice(0, max).map((e) => {
    const label = e.getAttribute('aria-label');
    const byLabel = label && e.localName + '[aria-label=' + JSON.stringify(label) + ']';
    const sel = byLabel && doc.querySelectorAll(byLabel).length === 1 ? byLabel : cssPath(e), name = nameOf(e);
    return sel + (name && !sel.includes(name) ? ' (' + JSON.stringify(name) + ')' : '');
  });
}
/** What a field holds now. */
function fieldValue(el) { return el.isContentEditable ? el.innerText : el.value; }

/** The control a click on el is meant for: el itself, or the checkbox, radio button or field its label belongs to. */
function controlOf(el) {
  if (el.matches('input, select, textarea')) return el;
  // The nearest one counts: a link inside a checkbox's label is a link, not the checkbox.
  const c = el.closest('[role=checkbox], [role=switch], [role=radio], [role=menuitemcheckbox], [role=menuitemradio], label, button, a[href], [role=button], [role=link], [role=tab], [role=option], [role=menuitem], summary, [contenteditable=""], [contenteditable="true"]');
  return (c?.localName === 'label' ? c.control : c) || el;
}
/** 'toggle' (a click must change checked), 'radio' (a click must leave it chosen), 'field' (a click must focus it), or
 *  'other' (a click may do anything). */
function kindOf(c) {
  const role = c.getAttribute('role') || '';
  if (c.type === 'radio' && c.localName === 'input' || /^(radio|menuitemradio)$/.test(role)) return 'radio';
  if (c.type === 'checkbox' && c.localName === 'input' || /^(checkbox|switch|menuitemcheckbox)$/.test(role)) return 'toggle';
  if (c.matches('textarea, select') || c.isContentEditable || c.localName === 'input' && !/^(button|submit|reset|image|file)$/.test(c.type)) return 'field';
  return 'other';
}
/** Whether a control is on: true, false, or 'mixed'; null if it has no such state. */
function checkedOf(c) {
  if (c.localName === 'input' && /^(checkbox|radio)$/.test(c.type)) return c.indeterminate ? 'mixed' : c.checked;
  const v = c.getAttribute('aria-checked');
  return v === null ? null : v === 'mixed' ? v : v === 'true';
}

// ---- watching what an action does --------------------------------------------------------------------------------
/** Start noting what changes in el's page and in the pages around and inside it that script can reach (without el: this
 *  page). Until effectMark, what changes is noise the page makes by itself (timers, polling, animation); afterwards the
 *  same kind of change in the same place still is. True when that is the tab's own page. */
function effectStart(el) {
  const home = outermost(el), KEY = '__tabharborEffect';
  home[KEY]?.stop();
  const control = el && controlOf(el);
  const w = home[KEY] = { el, control, path: control && cssPath(control), kind: control ? kindOf(control) : 'other', marked: 0, last: 0, n: 0, own: 0, removed: 0, busy: false, title: false, hits: new Map(), url: home.location.href, was: null, looked: '' };
  const noise = new WeakMap(), noisy = new WeakSet();
  const isRoot = (n) => n === n.ownerDocument?.body || n === n.ownerDocument?.documentElement;
  const keyOf = (m) => m.type === 'attributes' ? m.attributeName : m.type === 'characterData' ? '#text'
    : '+' + [...m.addedNodes, ...m.removedNodes].slice(0, 2).map((n) => (n.localName || '#') + '.' + (n.className?.baseVal ?? n.className ?? '')).join();
  const mine = (n) => el && (el.contains(n) || control.contains(n));
  // A tooltip comes from pointing at something, not from clicking it, and it can come late.
  const TIP = '[role=tooltip]', isTip = (m) => !!(m.target.nodeType === 1 ? m.target : m.target.parentElement)?.closest(TIP) || m.addedNodes.length > 0 && [...m.addedNodes].every((n) => n.nodeType === 1 && (n.matches(TIP) || n.querySelector(TIP)));
  const seen = (list) => {
    for (const m of list) {
      const t = m.target, key = keyOf(m);
      const head = (t.nodeType === 1 ? t : t.parentElement)?.closest('head');
      if (head && (t.nodeType === 1 ? t : t.parentElement).localName !== 'title') continue;   // styles and scripts being loaded
      if (!w.marked) {
        w.busy = true;
        if (!noise.has(t)) noise.set(t, new Set());
        noise.get(t).add(key);
        // A small part that re-renders itself (a clock) puts new nodes there each time, so all of it counts as noise.
        if (m.type === 'childList' && !isRoot(t) && (t.getElementsByTagName?.('*').length ?? 0) < 30) noisy.add(t);
        continue;
      }
      if (noise.get(t)?.has(key)) continue;
      let quiet = false;
      for (let n = t; n && !isRoot(n); n = n.parentNode || n.host) if (noisy.has(n)) { quiet = true; break; }
      if (quiet || isTip(m)) continue;
      w.last = performance.now();
      const added = [...m.addedNodes].filter((n) => n.nodeType === 1 && !/^(script|style|link|meta)$/.test(n.localName));
      const text = [...m.addedNodes].some((n) => !/^(script|style)$/.test(n.localName) && String(n.textContent).trim());
      // A pressed or focus style, a ripple: the element's own look, which says nothing about whether the page acted.
      const look = m.type === 'attributes' ? /^(class|style|data-.*|tabindex)$/.test(m.attributeName) : m.type === 'childList' && !text && !added.some((n) => n.matches('input, button, img, svg') || n.querySelector('input, button, img, svg'));
      if (look && mine(t)) { w.own++; continue; }
      w.n++;
      if (head) { w.title = true; continue; }
      w.removed += [...m.removedNodes].filter((n) => n.nodeType === 1).length;
      const hit = (n, revealed = false) => { if (n && w.hits.size < 300 && !(revealed && w.hits.has(n))) w.hits.set(n, revealed); };
      added.forEach((n) => hit(n));
      if (m.type === 'characterData') hit(t.parentElement); else if (text && !added.length) hit(t);
      // Something revealed rather than added: a menu or a dialog that was there, hidden.
      if (m.type === 'attributes' && /^(hidden|open|style|class|aria-hidden|aria-expanded|aria-invalid)$/.test(m.attributeName) && !isRoot(t) && !(el && t.contains(el))) hit(t, true);
    }
  };
  const o = new MutationObserver(seen), all = { subtree: true, childList: true, attributes: true, characterData: true };
  const over = (doc) => { o.observe(doc, all); for (const f of doc.querySelectorAll('iframe, frame')) try { if (f.contentDocument) over(f.contentDocument); } catch {} };
  over(home.document);
  w.flush = () => seen(o.takeRecords());
  w.stop = () => { o.disconnect(); delete home[KEY]; };
  return home.parent === home;
}
/** The action comes next: what changes from here on may be its effect. */
function effectMark(el) {
  const home = outermost(el), w = home.__tabharborEffect;
  if (!w) return;
  w.flush();
  w.marked = performance.now(); w.url = home.location.href;
  if (w.control) { w.was = checkedOf(w.control); w.looked = w.control.getAttribute('class') || ''; w.focus = deepActive(w.control.ownerDocument); }
}
/** What has changed since effectMark. null when the page that was watched is no longer there. */
function effectRead(el) {
  const home = outermost(el), w = home?.__tabharborEffect;
  if (!w) return null;
  w.flush();
  const now = performance.now(), out = { n: w.n, own: w.own, removed: w.removed, busy: w.busy, moved: home.location.href !== w.url ? home.location.href : null, quietMs: Math.round(now - Math.max(w.last, w.marked)), kind: w.kind };
  if (w.control) {
    // A re-render can put a new element in the control's place: that one holds the state now.
    let c = w.control;
    out.unloaded = !c.ownerDocument.defaultView;   // the frame it was in has loaded another page
    if (!c.isConnected) try { c = c.ownerDocument.querySelector(w.path) || c; } catch {}
    const active = deepActive(c.ownerDocument);
    Object.assign(out, { was: w.was, is: checkedOf(c), gone: !c.isConnected, focused: !!active && (active === c || c.contains(active)),
      refocused: active && active !== w.focus && active !== c && !c.contains(active) && !isFrame(active) && active !== active.ownerDocument.body ? brief(active) + (nameOf(active) ? ' ' + JSON.stringify(nameOf(active)) : '') : null });
    const cls = (s) => new Set(String(s).split(/\s+/).filter(Boolean)), a = cls(w.looked), b = cls(c.getAttribute('class') || '');
    out.look = [...[...b].filter((x) => !a.has(x)).map((x) => '+' + x), ...[...a].filter((x) => !b.has(x)).map((x) => '-' + x)].slice(0, 4).join(' ');
  }
  return out;
}
/** What appeared since effectMark, in words, dialogs and messages first: ['dialog "Discard draft?"', '"Message sent"']. */
function effectWords(el) {
  const w = outermost(el)?.__tabharborEffect;
  if (!w) return [];
  const TELLING = '[role=dialog], [role=alertdialog], dialog[open], [role=alert], [role=status], [aria-live=assertive], [aria-live=polite], [role=menu], [role=listbox]';
  const live = [...w.hits.keys()].filter((n) => n.isConnected && shown(n)), out = w.title ? [{ rank: 3, text: 'title ' + JSON.stringify(clean(outermost(el).document.title, 80)) }] : [];
  for (const n of live) {
    const t = n.matches(TELLING) ? n : n.querySelector(TELLING) || n.closest(TELLING);
    const tell = t && shown(t) ? t : null;
    if (!tell && live.some((o) => o !== n && o.contains(n))) continue;
    const text = clean((tell || n).getAttribute('aria-label') || (tell || n).innerText, 80);
    if (!text) continue;
    const role = tell && (tell.getAttribute('role') || (tell.localName === 'dialog' ? 'dialog' : 'message'));
    out.push({ rank: /dialog|alert/.test(role || '') ? 0 : role ? 1 : w.hits.get(n) ? 4 : 2, text: (role ? role + ' ' : '') + JSON.stringify(text) });
  }
  // An attribute that changed on a part of the page may have revealed it, or not (a dialog dims the page behind it by
  // changing the whole of it): its text is told only when there is nothing surer to tell.
  const best = out.some((x) => x.rank < 4) ? out.filter((x) => x.rank < 4) : out;
  return [...new Set(best.sort((a, b) => a.rank - b.rank).map((x) => x.text))].slice(0, 4);
}

/** What stands beside a control that has no name of its own: the text of the smallest part of the page around it. */
function beside(el) {
  for (let p = el.parentElement, i = 0; p && i < 8; p = p.parentElement, i++) {
    const text = clean(p.innerText, 200);
    if (text) return text.length > 120 ? '' : clean(text, 60);
  }
  return '';
}
/** Checkboxes and switches a person sees and can click, but which the page hides from assistive technology, and so from
 *  the accessibility tree the snapshot is made of. */
function unseen(doc) {
  return [...doc.querySelectorAll('input[aria-hidden=true]:is([type=checkbox], [type=radio]), [aria-hidden=true]:is([role=switch], [role=checkbox], [role=radio])')]
    .filter((el) => shown(el) && el.offsetWidth > 1 && getComputedStyle(el).pointerEvents !== 'none').slice(0, 40);
}

/** The text a person can read in a page, its frames of the same site included. */
function pageText(doc) {
  return [doc.body ? doc.body.innerText : '', ...[...doc.querySelectorAll('iframe, frame')].map((f) => { try { return f.contentDocument && shown(f) ? pageText(f.contentDocument) : ''; } catch { return ''; } })].filter(Boolean).join('\n');
}

/** Resolves once the page has stopped changing for quietMs, or after maxMs. */
function untilQuiet(quietMs, maxMs) {
  return new Promise((done) => {
    let t; const o = new MutationObserver(() => { clearTimeout(t); t = setTimeout(fin, quietMs); });
    const cap = setTimeout(fin, maxMs);
    function fin() { o.disconnect(); clearTimeout(cap); clearTimeout(t); done(true); }
    o.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    t = setTimeout(fin, quietMs);
  });
}

const FUNCTIONS = new Map([appValue, cssPath, brief, clean, shown, isFrame, nameOf, findAll, pick, byText, frameSel, framePath, inFrames, hitTest, hitThrough, aim, outermost,
  deepActive, fields, fieldValue, controlOf, kindOf, checkedOf, effectStart, effectMark, effectRead, effectWords, beside, unseen, pageText, untilQuiet].map((f) => [f.name, String(f)]));
const named = (source) => [...FUNCTIONS.keys()].filter((n) => new RegExp(`\\b${n}\\b`).test(source));
const USES = new Map([...FUNCTIONS].map(([n, source]) => [n, named(source)]));

/** `body` with the functions above that it uses, directly or through one another, put in front of it. */
export function withLib(body) {
  const need = new Set(named(body));
  for (const n of need) for (const m of USES.get(n)) need.add(m);   // a Set visits what is added while it is walked
  return [...need].map((n) => FUNCTIONS.get(n)).join('\n') + `\n${body}`;
}
/** An expression that runs `body` (statements; `return` gives the result) with the functions above in reach. */
export const script = (body) => `(() => { ${withLib(body)} })()`;
