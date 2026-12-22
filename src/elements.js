// Finding elements, and the handle every tool acts through. A target is a snapshot ref (e12) or a selector; either gives
// one El, wherever on the tab it is: the page itself, a frame of the same site, or a frame of another site at any depth.
import { Err } from './errors.js';
import { script, withLib } from './inpage.js';
import { pause } from './call.js';

const isRef = (target) => /^e\d+$/.test(target);

/** One element of the tab. `session` is the session of the page it is in. */
export class El {
  constructor(tab, objectId, session, target) { this.tab = tab; this.objectId = objectId; this.session = session; this.target = target; }

  /** Run `body` in the element's page with `this` the element, `args` the arguments and the functions of inpage.js in
   *  reach. Undefined if it opened a dialog, which then waits for an answer. */
  async js(body, ...args) {
    const r = await this.tab.orDialog(this.send('Runtime.callFunctionOn', {
      returnByValue: true, awaitPromise: true, userGesture: true, arguments: args.map((value) => ({ value })),
      functionDeclaration: `function (...args) { ${withLib(body)} }`,
    }));
    if (r?.exceptionDetails) throw new Err('eval_error', r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r?.result?.value;
  }
  /** Clean up in the element's page after the call: never waited for, never an error. */
  tidy(body) { this.tab.tidy('Runtime.callFunctionOn', { objectId: this.objectId, functionDeclaration: `function () { ${withLib(body)} }` }, this.session); }
  send(method, params = {}) { return this.tab.send(method, { objectId: this.objectId, ...params }, undefined, this.session); }

  /** The <iframe> holding the outermost page script can reach from this element, as an El; null for the tab's own. */
  async frame() {
    const { result } = await this.send('Runtime.callFunctionOn', { functionDeclaration: `function () { ${withLib('return outermost(this).document;')} }` });
    const o = await this.tab.frames.holderOf(result.objectId, this.session);
    return o && new El(this.tab, o.objectId, o.session, this.target);
  }

  /** Where on the tab to put the mouse: scrolled into view, standing still, and with nothing in the way. A click that
   *  would land on something else is refused, not made. */
  async point() {
    await this.send('DOM.scrollIntoViewIfNeeded').catch(() => {});
    // An element still moving (an opening menu, a page scrolling to it) would be missed.
    let at = await this.js('return aim(this);');
    for (let i = 0; i < 12; i++) {
      await pause(40);
      const next = await this.js('return aim(this);'), still = next && at && next.x === at.x && next.y === at.y && next.hidden === at.hidden && next.cover === at.cover;
      at = next;
      if (still) break;
    }
    // Out through the frames script cannot step out of by itself.
    for (let el = this; at && !at.hidden && !at.cover && !at.top;) {
      el = await el.frame();
      if (!el) break;
      at = await el.js('return hitThrough(this, args[0], args[1]);', at.x, at.y);
    }
    this.tab.noDialog();
    if (!at || at.hidden) throw new Err('not_visible', 'element has no visible box. Use inspect to see why, or click with via:"js".');
    if (at.cover) throw new Err('obscured', `the element is covered by ${at.cover}, so a mouse click would not reach it. Dismiss what covers it, or use via:"js" / via:"keyboard" to activate it another way.`);
    return at;
  }

  /** Give the element the keyboard focus, as clicking into it would. False if it cannot take it. */
  focus() { return this.js('this.focus({ preventScroll: true }); const a = deepActive(this.ownerDocument); return a === this || this.contains(a) || this.getRootNode().activeElement === this;'); }
}

/** The refs a tab's snapshots handed out. A ref is never reused for a different element: it either still means the same
 *  node or fails as stale. */
export class Refs {
  #byRef = new Map(); #byNode = new Map(); #next = 0;
  of(backendNodeId, session) {
    const key = `${session}:${backendNodeId}`;
    let ref = this.#byNode.get(key);
    if (!ref) { ref = `e${++this.#next}`; this.#byNode.set(key, ref); this.#byRef.set(ref, { node: backendNodeId, session }); }
    return ref;
  }
  get(ref) { return this.#byRef.get(ref); }
  reset() { this.#byRef.clear(); this.#byNode.clear(); }
}

/** The element a target names. Never "something similar": a target that names nothing is an error that says what would. */
export async function find(tab, target, choose) {
  tab.noDialog();
  if (isRef(target)) return findRef(tab, target);
  let el = await locate(tab, target, choose);
  if (el) return el;
  // Selectors look in the page itself. If the element is in one of its frames, the selector that reaches it is given.
  let where = await framesWith(tab, target);
  // A page that has just loaded and is still fetching its parts is given a moment; one that has settled is not.
  for (const end = Date.now() + 3000; !where.length && tab.arriving() && Date.now() < end;) {
    await pause(200);
    if (el = await locate(tab, target, choose)) return el;
    if (!tab.arriving()) where = await framesWith(tab, target);
  }
  throw new Err('not_found', `No element matches ${target}${where.length ? ` in the page itself. It is inside a frame: use ${where.slice(0, 3).map((s) => JSON.stringify(s)).join(' or ')}.` : ''}`);
}

async function findRef(tab, target) {
  // Nothing has been done when a ref is stale. Saying the page moved on by itself keeps an agent from assuming it did.
  const stale = (what) => new Err('stale_ref', `${target} ${what}${tab.snapUrl && tab.url !== tab.snapUrl ? `; the page has moved on by itself since your snapshot (now ${tab.url.slice(0, 150)})` : ''}. Nothing was done. Take a new snapshot.`);
  const ref = tab.refs.get(target);
  if (!ref) throw stale('is not a ref from this tab\'s current page');
  if (!tab.frames.has(ref.session)) throw stale('was in a frame that has gone');
  let el;
  try { el = new El(tab, (await tab.send('DOM.resolveNode', { backendNodeId: ref.node }, undefined, ref.session)).object.objectId, ref.session, target); }
  catch (e) { if (e.code !== 'cdp_error') throw e; throw stale('no longer exists on the page'); }
  // A removed element can still be resolved while something holds it; it is just as stale.
  if (await el.js('return this.isConnected;') === false) throw stale('has been removed from the page');
  return el;
}

/** Run statements in one page of the tab (frames.js). */
const inPage = (tab, page, body, params) => tab.send('Runtime.evaluate', { expression: script(body), contextId: page.contextId, ...params }, undefined, page.session);

/** The first match of a selector, visible ones first, as an El; null if nothing matches. A chain ("iframe >> #card")
 *  steps into frames, whatever site they are from. `choose` is the in-page expression that picks among all matches. */
export async function locate(tab, selector, choose = 'all.find(shown) || all[0] || null', page = tab.frames.own) {
  const r = await inPage(tab, page, `const all = findAll(${JSON.stringify(selector)}); return ${choose};`);
  if (r.exceptionDetails) throw new Err('bad_selector', `Invalid selector: ${selector}. Use a snapshot ref, CSS, text=…, tag:has-text("…") or "… >> nth=N".`);
  if (r.result.objectId) return new El(tab, r.result.objectId, page.session, selector);
  const parts = selector.split(/\s*>>\s*/);
  for (let i = parts.length - 1; i > 0; i--) {
    const { result } = await inPage(tab, page, `const f = pick(${JSON.stringify(parts.slice(0, i).join(' >> '))}); return f && isFrame(f) && !f.contentDocument ? f : null;`);
    const inner = result.objectId && await pageInside(new El(tab, result.objectId, page.session, selector));
    if (inner) return locate(tab, parts.slice(i).join(' >> '), choose, inner);
  }
  return null;
}

/** The page inside an <iframe> element, or null when the element is no frame. */
export async function pageInside(el) {
  const { node } = await el.send('DOM.describeNode').catch(() => ({}));
  return node?.frameId ? el.tab.frames.pageIn(node.frameId, el.session) : null;
}

/** Selectors that do reach a target found only inside frames: "iframe[title=Pay] >> #card". */
export async function framesWith(tab, selector) {
  const inside = (page) => inPage(tab, page, `let here = 0; try { here = findAll(${JSON.stringify(selector)}).length; } catch {} return { here, below: inFrames(${JSON.stringify(selector)}, document, '', []).slice(0, 3).map((w) => w.frame) };`, { returnByValue: true })
    .then((r) => r.result?.value, () => null);
  const out = ((await inside(tab.frames.own))?.below || []).map((f) => `${f} >> ${selector}`);
  for (const page of await tab.frames.apart()) {
    const r = await inside(page);
    if (!r?.here && !r?.below.length) continue;
    let way = '';
    try {
      const h = await tab.frames.holder(page);
      for (let f = new El(tab, h.objectId, h.session, ''); f; f = await f.frame()) way = `${await f.js('return framePath(this);')} >> ${way}`;
    } catch { continue; }   // the frame went away meanwhile
    if (r.here) out.push(way + selector);
    for (const f of r.below) out.push(`${way}${f} >> ${selector}`);
  }
  return out;
}

/** Whether `body` (in-page statements) returns true in the tab's own page or in any page apart from it. */
export async function anyPage(tab, body) {
  for (const page of [tab.frames.own, ...await tab.frames.apart()]) if ((await inPage(tab, page, body, { returnByValue: true }).catch((e) => { if (e.code === 'cancelled' || e.code === 'tab_gone') throw e; return null; }))?.result?.value === true) return true;
  return false;
}
