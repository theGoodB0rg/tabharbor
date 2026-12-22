// Waiting for a page to reach a state: text, a selector or an address, there or gone. The one definition of such a
// condition, used by wait and by handoff.
import { Err } from './errors.js';
import { pause } from './call.js';
import { anyPage, framesWith, locate } from './elements.js';
import { script } from './inpage.js';

const MAX_MS = 600000;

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

export async function wait(tab, { ms, text, selector, url, gone, timeoutMs = 15000 } = {}) {
  if (ms !== undefined) { ms = Math.min(Math.max(Number(ms) || 0, 0), MAX_MS); await pause(ms); return `waited ${ms}ms`; }
  const cond = { selector, text, url, gone };
  if (!condition(cond)) throw new Err('bad_args', 'wait needs one of: ms, text, selector, url');
  timeoutMs = Math.min(Number(timeoutMs) || 0, MAX_MS);
  for (const deadline = Date.now() + timeoutMs; ;) {
    if (await met(tab, cond)) return url ? `url ${urlVerb(url, gone)} ${JSON.stringify(url)}: ${tab.url}` : `${condition(cond)} ${gone ? 'is gone' : 'is present'}`;
    if (Date.now() > deadline) {
      if (url) throw new Err('timeout', `Waited ${timeoutMs}ms until the address ${urlVerb(url, gone)} ${JSON.stringify(url)}; it is ${tab.url}${gone ? '' : urlHint(tab.url, url)}`);
      throw new Err('timeout', `Waited ${timeoutMs}ms for ${condition(cond)} to ${gone ? 'go away' : 'appear'}; it did not.${await diagnose(tab, selector, text)}`);
    }
    await pause(url ? 200 : 150);
  }
}

/** One check of a condition: the selector or text is on the page, or the address contains url (or, with gone, the
 *  opposite). Text is looked for in the page and in the frames shown in it, as a snapshot shows them. */
export async function met(tab, { selector, text, url, gone }) {
  tab.alive();
  if (url) { await tab.refreshInfo(); return urlMatches(tab.url, url) === !gone; }
  let ok;
  try {
    ok = selector ? await tab.evaluate(script(`return findAll(${JSON.stringify(selector)}).length > 0;`)) || (selector.includes('>>') && !!await locate(tab, selector))
      : await anyPage(tab, `return (window.parent === window || innerWidth * innerHeight > 0) && pageText(document).includes(${JSON.stringify(text)});`);
  } catch (e) { if (['dialog_open', 'tab_gone', 'cancelled'].includes(e.code)) throw e; return false; }   // a page that cannot answer proves nothing
  return ok === !gone;
}

/** What the page did contain when a wait timed out, so a stale selector reads as a stale selector, not a tool fault. */
async function diagnose(tab, selector, text) {
  const d = await tab.evaluate(script(`
    const count = (s) => { try { return findAll(s).length; } catch { return -1; } };
    const r = { title: document.title, url: location.href, state: document.readyState, iframes: count('iframe'), elements: count('*') };
    const sel = ${JSON.stringify(selector || null)}, text = ${JSON.stringify(text || null)};
    if (sel) {
      r.matches = count(sel);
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
    return r;`)).catch(() => null);
  if (!d) return '';
  const inside = selector && !d.matches ? await framesWith(tab, selector).catch(() => []) : [];
  const out = [`page: ${JSON.stringify(d.title)} (${d.state}), ${d.elements} elements, ${d.iframes} iframe(s)`];
  if (selector) {
    out.push(`${selector} matches ${d.matches === -1 ? 'nothing (invalid selector)' : `${d.matches} element(s) now`}`);
    if (d.parts?.length) out.push(`its parts on their own: ${d.parts.map(([p, n]) => `${p} ${n}`).join(', ')}`);
    if (d.custom?.length) out.push(`most common custom elements: ${d.custom.map(([t, n]) => `${t} ${n}`).join(', ')}`);
    if (inside.length) out.push(`it IS inside a frame, where a plain selector does not look: wait for selector ${inside.slice(0, 2).map((s) => JSON.stringify(s)).join(' or ')}`);
    else if (d.iframes) out.push('it is not inside any frame on the page either');
  }
  if (text) out.push(d.ignoringCase ? `the text IS on the page with different capitalisation (wait is case-sensitive)` : `page text is ${d.bodyChars} chars and does not contain it, in any case`);
  return '\n' + out.map((l) => '  ' + l).join('\n');
}
