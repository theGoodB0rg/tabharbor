// Reading a page: the snapshot agents work from, plain text, a picture, one element in full, and an accessibility check.
import { Err } from './errors.js';
import { pause } from './call.js';
import { El, find, pageInside } from './elements.js';
import { script } from './inpage.js';
import { quiet } from './settle.js';

const INTERACTIVE = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'slider',
  'spinbutton', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option', 'listbox', 'treeitem', 'textarea']);
const FORM = new Set(['textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'listbox']);
const SKIP = new Set(['none', 'generic', 'InlineTextBox', 'LineBreak', 'RootWebArea', 'presentation']);

// Which of several matches a region means: the first one that is visible and has text (Drive keeps 9 menus, only the
// open one has content). The reader is told which one that was.
const REGION = `(() => { const txt = (el) => ((isFrame(el) ? el.contentDocument?.body?.innerText : el.innerText) || '').trim();
  return all.find((el) => shown(el) && txt(el)) || all.find(shown) || all[0] || null; })()`;

/** @param {string} within read only that region of the page (far fewer tokens)
 *  @param {boolean} changes let what an action set off finish first, and give only what is new since the last snapshot */
export async function snapshot(tab, { interactive = false, selectors = false, within = null, changes = false, maxChars = 30000 } = {}) {
  tab.noDialog();
  if (changes) await quiet(tab);
  const lines = [], refLines = selectors ? [] : null, nameless = [], own = tab.sessionId;
  let region = null, root = null, meta = null, start = own;
  if (within) {
    region = await find(tab, within, REGION);
    if (!/^e\d+$/.test(within)) meta = await region.js('const all = findAll(args[0]); return { n: all.length, at: all.indexOf(this) + 1, sel: cssPath(this), frames: all.length > 1 && all.every(isFrame) ? all.slice(0, 8).map(frameSel) : null };', within);
    // A frame from another site is read through its own session, whole.
    const inner = await pageInside(region);
    if (inner && inner.session !== region.session) { start = inner.session; region = null; } else { start = region.session; root = (await region.send('DOM.describeNode')).node.backendNodeId; }
  }
  // Only frames inside the region belong to it; the rest of the page's iframes are not part of what was asked for.
  const inRegion = async (objectId, session) => {
    if (!region) return true;
    if (session !== region.session) return false;
    const r = await region.send('Runtime.callFunctionOn', { functionDeclaration: 'function (o) { return this.contains(o); }', arguments: [{ objectId }], returnByValue: true }).catch(() => null);
    return r?.result?.value === true;
  };
  const ownerIn = async (frameId, session) => {
    try {
      const { backendNodeId } = await tab.send('DOM.getFrameOwner', { frameId }, undefined, session);
      return inRegion((await tab.send('DOM.resolveNode', { backendNodeId }, undefined, session)).object.objectId, session);
    } catch { return false; }
  };
  /** One session's page and the frames that share it. scoped: still looking for the region in it. */
  const page = async (session, base, scoped) => {
    const walk = async (ft, depth, scoped) => {
      let nodes;
      try { ({ nodes } = await tab.send('Accessibility.getFullAXTree', { frameId: ft.frame.id }, undefined, session)); }
      catch (e) { if (e.code !== 'cdp_error') throw e; if (ft.frame.url) lines.push(`${'  '.repeat(depth)}- iframe ${short(ft.frame.url)} (not readable from this tab)`); return; }   // no address yet: it is only being made
      // A region named with a frame chain ("iframe[title=Pay] >> form") lies in a frame's own page: look for it there.
      if (scoped && root !== null && !nodes.some((n) => n.backendDOMNodeId === root)) { for (const child of ft.childFrames || []) await walk(child, depth, true); return; }
      if (depth > base) lines.push(`${'  '.repeat(depth - 1)}- iframe ${short(ft.frame.url)}:`);
      const head = lines.length, at = tab.frames.pageIn(ft.frame.id, session) || { session };
      render(tab, nodes, { depth, interactive, session, root: scoped ? root : null, refLines, unseen: scoped && root !== null ? [] : await unseen(tab, at), nameless }, lines);
      for (const child of ft.childFrames || []) if (!scoped || root === null || await ownerIn(child.frame.id, session)) await walk(child, depth + 1, false);
      if (depth > base && lines.length === head) lines.pop();   // a frame with nothing in it to read: a helper, not content
    };
    await walk((await tab.send('Page.getFrameTree', {}, undefined, session)).frameTree, base, scoped);
  };
  await page(start, 0, true);
  // Frames from other sites are pages of their own, with their own session; each is read below the page that holds it.
  const read = new Set([start]);
  for (let more = true; more;) {
    more = false;
    for (const session of tab.frames.children()) {
      if (read.has(session)) continue;
      const owner = await tab.frames.holderOfSession(session).catch(() => null);
      if (!owner || !read.has(owner.session) || !await inRegion(owner.objectId, owner.session).then((yes) => yes || (region && owner.session !== region.session))) continue;
      read.add(session); more = true;
      try {
        const { frameTree } = await tab.send('Page.getFrameTree', {}, undefined, session);
        lines.push(`- iframe ${short(frameTree.frame.url)} (cross-origin):`);
        const head = lines.length;
        await page(session, 1, false);
        if (lines.length === head) lines.pop();
      } catch (e) { if (e.code !== 'cdp_error') throw e; }   // it went away while it was read
    }
  }
  // A control without a name is told apart by the text beside it.
  await Promise.all(nameless.slice(0, 40).map(async ({ index, backendNodeId, session }) => {
    try {
      const { object } = await tab.send('DOM.resolveNode', { backendNodeId }, undefined, session);
      const text = await new El(tab, object.objectId, session, '').js('return beside(this);');
      if (text) lines[index] += ` beside ${JSON.stringify(text)}`;
    } catch {}
  }));
  // Verbose mode: a CSS selector for every interactive element, as a second way to address it.
  await Promise.all((refLines || []).slice(0, 400).map(async ({ index, backendNodeId, session }) => {
    try {
      const { object } = await tab.send('DOM.resolveNode', { backendNodeId }, undefined, session);
      lines[index] += ` sel=${JSON.stringify(await new El(tab, object.objectId, session, '').js('return cssPath(this);'))}`;
    } catch {}
  }));
  await tab.refreshInfo();
  tab.snapUrl = tab.url;
  // changes: only lines that are new since this tab's previous snapshot, so an agent sees what an action did.
  let shown = lines, note = '';
  if (changes && tab.lastSnapshot) {
    const before = new Set(tab.lastSnapshot), now = new Set(lines);
    shown = lines.filter((l) => !before.has(l));
    note = `changes since last snapshot: ${shown.length} new line(s), ${tab.lastSnapshot.filter((l) => !now.has(l)).length} gone\n`;
  }
  tab.lastSnapshot = lines;
  let body = shown.join('\n');
  if (body.length > maxChars) body = body.slice(0, maxChars) + `\n… truncated at ${maxChars} chars (use interactive:true, within:<selector>, or a larger maxChars)`;
  let scope = '';
  if (within) {
    scope = `(within ${within})\n`;
    if (meta?.frames) scope += `${meta.n} frames match; this is match ${meta.at} (${meta.frames[meta.at - 1] ?? meta.sel}). To read another, name it: ${meta.frames.filter((f, i) => i !== meta.at - 1).join(', ')}.\n`;
    else if (meta?.n > 1) scope += `${meta.n} elements match; this is match ${meta.at}${meta.at > 1 ? ', the first that is visible and has text' : ''} (${meta.sel}).\n`;
  }
  const empty = changes ? '(no changes)' : within ? `(this region is empty: nothing readable inside ${within})` : '(empty page)';
  return `${tab.title}\n${tab.url}\n${scope}${note}${body || empty}`;
}

/** A frame's address, without the long tail that says nothing to a reader. */
const short = (url) => (url.length > 100 ? url.split(/[?#]/)[0].slice(0, 100) + '…' : url);

/** The controls in one page that its accessibility tree leaves out (inpage.js, unseen): { backendNodeId, role, checked }. */
async function unseen(tab, page) {
  try {
    const { result } = await tab.send('Runtime.evaluate', { expression: script('return unseen(document);'), contextId: page.contextId }, undefined, page.session);
    if (!result.objectId || result.description === 'Array(0)') return [];
    const { result: items } = await tab.send('Runtime.getProperties', { objectId: result.objectId, ownProperties: true }, undefined, page.session);
    return await Promise.all(items.filter((p) => p.value?.objectId && /^\d+$/.test(p.name)).map(async ({ value }) => {
      const el = new El(tab, value.objectId, page.session, '');
      return { backendNodeId: (await el.send('DOM.describeNode')).node.backendNodeId, ...await el.js('return { role: this.getAttribute("role") || this.type, checked: checkedOf(this) };') };
    }));
  } catch (e) { if (e.code === 'cancelled' || e.code === 'tab_gone') throw e; return []; }
}

/** One page's accessibility tree as lines, from its root or from one element of it.
 *  @param {{ backendNodeId, session, index }[]|null} refLines collects the interactive elements, for selectors */
function render(tab, nodes, { depth: baseDepth, interactive: interactiveOnly, session, root: rootBackendId = null, refLines, unseen: hidden = [], nameless }, out) {
  const left = new Map(hidden.map((h) => [h.backendNodeId, h]));
  const control = (depth, h) => {
    nameless.push({ index: out.length, backendNodeId: h.backendNodeId, session });
    refLines?.push({ index: out.length, backendNodeId: h.backendNodeId, session });
    out.push(`${'  '.repeat(depth)}- ${h.role} [ref=${tab.refs.of(h.backendNodeId, session)}]${h.checked ? ' [checked]' : ''}`);
    left.delete(h.backendNodeId);
  };
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  // When scoped (within), start from the AX node for that element; if it isn't in this frame's tree, render nothing.
  const root = rootBackendId != null ? nodes.find((n) => n.backendDOMNodeId === rootBackendId) : (nodes.find((n) => !n.parentId) || nodes[0]);
  if (!root) return;
  const prop = (n, name) => n.properties?.find((p) => p.name === name)?.value?.value;
  const visit = (n, depth, parentName) => {
    if (!n) return;
    if (left.has(n.backendDOMNodeId)) return control(depth, left.get(n.backendDOMNodeId));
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
        line += ` [ref=${tab.refs.of(n.backendDOMNodeId, session)}]`;
        refLines?.push({ index: out.length, backendNodeId: n.backendDOMNodeId, session });
        if (!name && FORM.has(role)) nameless.push({ index: out.length, backendNodeId: n.backendDOMNodeId, session });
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
  for (const h of left.values()) control(baseDepth, h);
}

export async function text(tab, { within, maxChars = 30000 } = {}) {
  let t;
  if (!within) t = await tab.evaluate('document.body ? document.body.innerText : ""');
  else {
    const el = await find(tab, within), inner = await pageInside(el);
    t = inner ? (await tab.send('Runtime.evaluate', { returnByValue: true, expression: 'document.body ? document.body.innerText : ""', contextId: inner.contextId }, undefined, inner.session)).result.value
      : await el.js('return this.innerText || this.textContent || "";');
  }
  t = String(t);
  return t.length > maxChars ? t.slice(0, maxChars) + `\n… truncated at ${maxChars} chars` : t;
}

/** The tab as PNG (base64). */
export async function screenshot(tab, { fullPage = false } = {}) {
  tab.noDialog();
  // While recording, the screencast already keeps the tab painted, so a plain capture works and must not restart it.
  if (tab.recorder?.live) {
    if (fullPage) throw new Err('bad_args', 'A full-page screenshot would resize the tab mid-recording. Stop the recording first.');
    return (await tab.send('Page.captureScreenshot', { format: 'png' })).data;
  }
  // Page.captureScreenshot stalls on tabs that are not being painted, which is every background tab (measured:
  // 15 s timeouts). A screencast makes Chrome produce frames for the tab regardless, in ~50 ms, even 8 at once.
  let resized = false, latest = null, wake = () => {};
  const sink = (f) => { latest = f; wake(); };
  try {
    if (fullPage) {
      // Keep the emulated device (width, mobile, pixel ratio) and only make the tab as tall as the page.
      const { cssContentSize: s, cssLayoutViewport: v } = await tab.send('Page.getLayoutMetrics');
      const base = tab.viewport || { width: Math.ceil(v.clientWidth), deviceScaleFactor: 0, mobile: false };
      await tab.send('Emulation.setDeviceMetricsOverride', { ...base, height: Math.min(Math.ceil(s.height), 8000) });
      resized = true;
      await pause(150);
    }
    tab.frameSinks.add(sink);
    await tab.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
    const deadline = Date.now() + 10000;
    while (!latest && Date.now() < deadline) await new Promise((r) => { wake = r; setTimeout(r, 200); });
    if (!latest) throw new Err('screenshot_failed', 'Chrome produced no frame for this tab within 10s.');
    // The first frame can be the last one painted before the tab went idle; give a fresher one a moment to arrive.
    await pause(200);
    return latest.data;
  } finally {
    tab.frameSinks.delete(sink);
    await tab.send('Page.stopScreencast').catch(() => {});
    if (resized) await tab.setViewport(tab.viewport).catch(() => {});
  }
}

/** Everything known about one element: how to address it, what it responds to, and what could stop a click. */
export async function inspect(tab, target) {
  const el = await find(tab, target);
  const d = await el.js(`
    const hit = this.getClientRects().length ? aim(this) : null;
    const r = this.getBoundingClientRect(), cs = getComputedStyle(this);
    const attrs = {}; for (const a of [...this.attributes].slice(0, 25)) attrs[a.name] = a.value.slice(0, 120);
    return {
      tag: this.localName, selector: cssPath(this), text: (this.innerText || this.value || '').trim().slice(0, 160), attrs,
      box: [r.x, r.y, r.width, r.height].map(Math.round), inViewport: r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth,
      visible: r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0,
      disabled: !!this.disabled || this.getAttribute('aria-disabled') === 'true', pointerEvents: cs.pointerEvents, cursor: cs.cursor,
      focusable: this.tabIndex >= 0, editable: this.isContentEditable || /^(input|textarea|select)$/.test(this.localName),
      coveredBy: hit?.cover || null, inFrame: window !== window.top, inShadowDom: this.getRootNode() !== document,
      form: this.form ? cssPath(this.form) : undefined,
    };`);
  // Listeners on the element and on its ancestors (most frameworks delegate, so the handler is often higher up).
  const listeners = async (id) => (await tab.send('DOMDebugger.getEventListeners', { objectId: id, depth: 0 }, undefined, el.session).catch(() => ({ listeners: [] }))).listeners;
  const own = [...new Set((await listeners(el.objectId)).map((l) => l.type))];
  const doc = (await tab.send('Runtime.callFunctionOn', { objectId: el.objectId, functionDeclaration: 'function () { return this.ownerDocument; }' }, undefined, el.session)).result.objectId;
  const delegated = [...new Set((await listeners(doc)).map((l) => l.type))].filter((t) => /click|pointer|mouse|key|input|change|submit|touch/.test(t));
  const ax = (await el.send('Accessibility.getPartialAXTree', { fetchRelatives: false }).catch(() => ({ nodes: [] }))).nodes[0];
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
export async function audit(tab) {
  // Names and labels are often filled in by script a moment after the page loads, so a problem has to still be there
  // once the page has been quiet for a second.
  let found = await problems(tab);
  if (Object.keys(found).length) { await quiet(tab, 1000, 5000); found = await problems(tab); }
  const rules = Object.entries(found);
  if (!rules.length) return 'No structural accessibility problems found (checks: names, alt text, headings, ids, keyboard reachability, lang/title). Colour contrast is not checked.';
  return rules.map(([rule, sels]) => `${rule} (${sels.length})${sels[0] ? ':\n' + sels.slice(0, 8).map((s) => `  ${s}`).join('\n') + (sels.length > 8 ? `\n  … ${sels.length - 8} more` : '') : ''}`).join('\n')
    + '\nColour contrast is not checked.';
}

const problems = (tab) => tab.evaluate(script(`
    const out = {}; const add = (rule, el) => { if (!el?.closest('.skiptranslate, [id^=goog-gt-], [class^=goog-te]')) (out[rule] ||= []).push(el ? cssPath(el) : ''); };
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
    return out;`));
