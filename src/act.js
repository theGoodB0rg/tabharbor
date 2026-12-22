// Acting on a page: click, type, fill, press, hover, scroll, upload. Every action goes the same way:
//   find    the one element meant (elements.js), wherever on the tab it is
//   check   that it can take the action: visible, not covered, able to hold text. If not, nothing is done
//   act     real mouse and keyboard input, sent to the tab
//   verify  against the page itself: is the box ticked now, does the field hold the text, did anything happen
//   report  what the page did. "clicked" alone never stands for a click the page ignored
import { Err } from './errors.js';
import { El, find, pageInside } from './elements.js';
import { Effect } from './settle.js';
import { script } from './inpage.js';
import { current, pause } from './call.js';
import { SECRET_FIELD } from './audit.js';

const KEYS = {
  Enter: [13, 'Enter', '\r'], Tab: [9, 'Tab', '\t'], Escape: [27, 'Escape'], Backspace: [8, 'Backspace'], Delete: [46, 'Delete'],
  Space: [32, 'Space', ' '], ArrowUp: [38, 'ArrowUp'], ArrowDown: [40, 'ArrowDown'], ArrowLeft: [37, 'ArrowLeft'], ArrowRight: [39, 'ArrowRight'],
  Home: [36, 'Home'], End: [35, 'End'], PageUp: [33, 'PageUp'], PageDown: [34, 'PageDown'],
};
const MODS = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Shift: 8 };
const ACTIVATES = new Set(['Enter', 'Space', 'Escape']);   // keys pressed to make something happen
const quote = (s, n = 80) => JSON.stringify(s.length > n ? s.slice(0, n) + '…' : s);
const tight = (s) => String(s ?? '').replace(/[\s\u00a0\u200b\ufeff]+/g, '');

// ---- input -------------------------------------------------------------------------------------------------------
const mouse = (tab, type, { x, y }, extra = {}) => tab.orDialog(tab.send('Input.dispatchMouseEvent', { type, x, y, ...extra }));
async function pressMouse(tab, at, sent, times = 1) {
  for (let n = 1; n <= times; n++) {
    await mouse(tab, 'mousePressed', at, { button: 'left', buttons: 1, clickCount: n });
    sent?.();
    await mouse(tab, 'mouseReleased', at, { button: 'left', clickCount: n });
  }
}
async function pressKey(tab, key, modifiers = 0) {
  let vk, code, text;
  if (KEYS[key]) [vk, code, text] = KEYS[key];
  else if (key.length === 1) { vk = key.toUpperCase().charCodeAt(0); code = /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : ''; text = key; }
  else throw new Err('bad_key', `Unknown key ${key}. Use a single character or one of: ${Object.keys(KEYS).join(', ')}`);
  const base = { key: key === 'Space' ? ' ' : key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
  const printable = text && !(modifiers & ~MODS.Shift);
  await tab.orDialog(tab.send('Input.dispatchKeyEvent', { ...base, type: printable ? 'keyDown' : 'rawKeyDown', ...(printable ? { text } : {}) }));
  await tab.orDialog(tab.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' }));
}

// ---- the pipeline ------------------------------------------------------------------------------------------------
/** Do `act` and say what came of it. act({ ready, sent }): ready() is awaited just before the input goes out, sent()
 *  is called once it has reached the page. If the tab closes after that (a sign-in popup closing itself on click), the
 *  action happened: it is reported as done, never as an error an agent might answer by doing it again.
 *  @param {string} did what was done, "clicked e12"; act may return a more exact text
 *  @param {(outcome) => string} report what to say about the outcome */
async function perform(tab, el, did, act, report, limits) {
  const fx = await Effect.start(tab, el);
  let sent = false;
  try {
    did = await act({ ready: () => fx.mark(), sent: () => { sent = true; acted(); } }) || did;
    const o = await fx.outcome(limits);
    if (o.loaded) tab.refs.reset();
    await tab.refreshInfo();
    return [did, await report(o),
      o.loaded || o.moved ? `The tab is now on: ${tab.title ? `${tab.title}  ` : ''}${tab.url}${o.loaded && o.unfinished ? ' (still loading: wait for the text or selector you need)' : ''}` : ''].filter(Boolean).join('\n');
  } catch (e) {
    if (sent && (e.code === 'tab_gone' || tab.gone)) return `${did}\nThe tab then closed; for a popup such as a sign-in window that is expected. Continue in your other tab (tab_select).`;
    throw e;
  } finally { fx.stop(); }
}
/** From here on a failure of this call no longer means "nothing happened". inputKind: the field typed into (audit.js). */
function acted(inputKind) { const c = current(); if (c) { c.acted = true; if (inputKind) c.inputKind = inputKind; } }

/** What the page did, in a line; '' when it did nothing worth naming. */
function effects(o) {
  if (o.dialog || o.loaded) return '';
  if (o.frameLoaded) return 'The frame it is in loaded a new page: take a new snapshot.';
  if (o.opened) return 'It opened a new tab.';
  const sent = o.calls.slice(0, 3).map((c) => c.text).join(', ') + (o.calls.length > 3 ? ` and ${o.calls.length - 3} more (see network)` : '');
  const late = o.unfinished ? ' The page is still working on it: wait for the text or selector you expect.' : '';
  if (o.words.length) return `On the page now: ${o.words.join('; ')}${sent ? `. It sent: ${sent}` : ''}.${late}`;
  if (o.changed) return `The page changed (no new text to read${o.removed ? `; ${o.removed} element(s) went away` : ''})${sent ? `. It sent: ${sent}` : ''}.${late}`;
  if (sent) return `The page did not change; it made the page send: ${sent}.${late}`;
  return '';
}

// ---- click -------------------------------------------------------------------------------------------------------
/** via: "mouse" (real pointer events, default), "js" (element.click()), "keyboard" (focus, then the key that activates
 *  this kind of element). Never one in place of another. */
export async function click(tab, target, { double = false, via = 'mouse' } = {}) {
  if (!['mouse', 'js', 'keyboard'].includes(via)) throw new Err('bad_args', 'via must be "mouse", "js" or "keyboard".');
  const el = await find(tab, target);
  const other = via === 'js' ? 'keyboard' : 'js';
  return perform(tab, el, `clicked ${target}${via === 'mouse' ? '' : ` via ${via}`}`, async ({ ready, sent }) => {
    if (via === 'mouse') {
      await mouse(tab, 'mouseMoved', await el.point());
      await ready();   // after the hover, so what hovering changes is not taken for the click's effect
      await pressMouse(tab, await el.point(), sent, double ? 2 : 1);   // hovering can move things or cover them
    } else if (via === 'js') {
      await ready(); sent();
      await el.js('this.click();');
    } else {
      if (!await el.focus()) throw new Err('not_focusable', `${target} cannot take keyboard focus, so it cannot be activated by keyboard. Try via:"js".`);
      // Enter on a checkbox does not tick it: it submits the form. Space is the key for controls that hold a state.
      const kind = await el.js('return kindOf(this);');
      await ready(); sent();
      await pressKey(tab, kind === 'toggle' || kind === 'radio' ? 'Space' : 'Enter');
    }
  }, (o) => {
    const did = effects(o), more = did ? `\n${did}` : '';
    const is = (v) => (v === 'mixed' ? 'partly checked' : v ? 'checked' : 'unchecked');
    if (o.loaded || o.frameLoaded || o.dialog || o.opened) return did;
    if ((o.kind === 'toggle' || o.kind === 'radio') && !o.gone && o.is !== null) {
      if (o.is !== o.was) return `It is now ${is(o.is)}.${more}`;
      if (o.kind === 'radio' && o.is === true) return `It was already chosen.${more}`;
      if (/^(alert)?dialog /.test(o.words[0])) return `It is still ${is(o.is)}: the page opened a dialog first.${more}`;
      return `No effect: it is still ${is(o.is)}, so the page did not take the click. Try via:"${other}", then check it with snapshot.${more}`;
    }
    if (did) return did;
    if (o.kind === 'field' && o.focused) return '';
    if (o.refocused) return `The focus is now on ${o.refocused}.`;
    if (o.other) return 'The page did not change, but it sent a request (see network).';
    if (o.look) return `Only its own look changed (class ${o.look}); nothing else on the page did.`;
    return `No effect within 1 s: the page did not change, navigate, open a window or send a request${o.busy ? ' beyond what it keeps doing by itself' : ''}${o.own ? ' (only the look of the element itself changed)' : ''}. An effect that takes longer (a dialog that opens after seconds) is not seen by this check, so read snapshot changes:true before clicking again. If that shows nothing new: click with via:"${other}", click a more specific element inside it (snapshot within it, or a text= selector), or inspect ${target} to see what handles it.`;
  });
}

export async function hover(tab, target) {
  const el = await find(tab, target);
  return perform(tab, el, `hovering ${target}`, async ({ ready, sent }) => { const at = await el.point(); await ready(); sent(); await mouse(tab, 'mouseMoved', at); }, effects, { noEffectMs: 300, capMs: 1500 });
}

export async function scroll(tab, { target, dx = 0, dy = 0 } = {}) {
  if (target) { await (await find(tab, target)).send('DOM.scrollIntoViewIfNeeded'); return `scrolled ${target} into view`; }
  const [x, y, moved] = await tab.evaluate(`(() => { const a = [scrollX, scrollY]; window.scrollBy({ left: ${Number(dx) || 0}, top: ${Number(dy) || 0}, behavior: 'instant' }); return [scrollX, scrollY, scrollX !== a[0] || scrollY !== a[1]]; })()`);
  return moved ? `scrolled by ${dx},${dy}; the page is now at ${Math.round(x)},${Math.round(y)}` : 'The page did not scroll: it is at its end, or the part that scrolls is an element inside it. Scroll to something in that part with target.';
}

// ---- text --------------------------------------------------------------------------------------------------------
// In the page: does this field hold a secret (a password, a one-time code, a card number…)? Decides whether what is
// typed into it may be logged (audit.js), or repeated in a result.
const SECRET = `const secret = this.type === 'password' || new RegExp(${JSON.stringify(SECRET_FIELD.source)}, 'i').test([this.name, this.id, this.autocomplete, this.getAttribute('aria-label'), this.placeholder].join(' '));`;
const FIX_DESYNC = ' Clear the field with fill "" and enter the text again with type; pick suggestions (mentions, autocomplete) with click on their snapshot ref, never with script.';

/** Focus a field for typing, or say why it cannot be typed into. Text goes to whatever has the focus, so without this
 *  check a hidden field's text lands in another one. Returns { secret, before }. */
async function enter(tab, el, { select = false } = {}) {
  acted();   // the focus moves
  const f = await el.js(`${SECRET}
    const out = { secret, before: fieldValue(this) };
    if (this.disabled) return { ...out, bad: 'is disabled' };
    if (this.readOnly) return { ...out, bad: 'is read-only' };
    if (!(this.isContentEditable || /^(input|textarea)$/.test(this.localName)) || /^(checkbox|radio|button|submit|reset|image|file)$/.test(this.type || '')) return { ...out, bad: 'is not a text field, select, or editable element', use: fields(this, 2) };
    if (this.getClientRects().length) this.scrollIntoView({ block: 'center', behavior: 'instant' });
    this.focus({ preventScroll: true });
    const a = deepActive(this.ownerDocument);
    if (a !== this && !this.contains(a)) return { ...out, unfocused: true, hidden: !shown(this), use: fields(this.ownerDocument, 4) };
    if (args[0]) { if (typeof this.select === 'function') this.select(); else this.ownerDocument.getSelection().selectAllChildren(this); }
    return out;`, select);
  acted(f.secret ? 'secret' : 'text');
  if (f.bad) throw new Err('not_editable', `${el.target} ${f.bad}. Nothing was typed.${f.use?.length ? ` It contains: ${f.use.join('; ')}.` : ''}`);
  if (f.unfocused) throw new Err('not_focusable', `${el.target} ${f.hidden ? 'is hidden' : 'cannot take the keyboard focus'}, so nothing was typed. ${f.use.length ? `Fields on the page that can be typed into: ${f.use.join('; ')}.` : 'The page shows no field that takes text.'}`);
  return f;
}

/** Does the field hold what was put into it? '' if so, else what it holds instead. */
async function verifyText(el, wanted, secret, exact) {
  await pause(50);   // apps re-render a controlled field within the input event; this covers a deferred update
  const r = await el.js(`const v = fieldValue(this), app = appValue(this);
    // Editors built on a hidden helper field (code editors) take the text out of it and show it beside it.
    let near = ''; if (!v) for (let p = this.parentElement, i = 0; p && i < 5 && !near; p = p.parentElement, i++) near = p.innerText || '';
    return { v, near: near.slice(0, 200000), gone: !this.isConnected, desync: app !== null && this.value !== undefined && app !== this.value ? app : null };`).catch(() => null);
  if (!r || r.gone) return '';   // the page moved on when it got the text (a code field that submits itself)
  const end = (v) => quote(v.length > 80 ? '…' + v.slice(-80) : v, 90);
  if (r.desync !== null) return `\nThe page's app does not hold what this field shows${secret ? '' : `: the field shows ${end(r.v)}, the app holds ${end(r.desync)}`}. It will act on its own value (a Send button may stay disabled; the next key may reset the field).${FIX_DESYNC}`;
  // A number the page writes its own way (12 / 34 for 1234, a phone number with its spaces) is the same number.
  const plain = /^[\d\s.,/()+-]*\d[\d\s.,/()+-]*$/.test(wanted) && /^[\d\s/()-]+$/.test(r.v) && !/[.,]/.test(wanted) ? (s) => s.replace(/\D/g, '') : tight;
  const has = plain(r.v), want = plain(wanted);
  if (exact ? has === want : has.includes(want)) return '';
  if (want && !has && tight(r.near).includes(want)) return '';
  if (!want) return `\nThe field is not empty: it still holds ${secret ? `${r.v.length} chars` : end(r.v)}.`;
  return `\nThe field does not hold exactly that: ${has ? `it now holds ${secret ? `something else, ${r.v.length} chars long` : quote(r.v)} (the page formats or limits what is typed)` : 'it is empty, so the page did not take the text'}.`;
}

/** Replace the content of a field, or choose an option of a <select>. */
export async function fill(tab, target, value) {
  const el = await find(tab, target);
  const how = await el.js('return this.localName === "select" ? "select" : /^(date|time|month|week|datetime-local|color|range)$/.test(this.type || "") ? "set" : "type";');
  if (how === 'select') {
    acted('text');
    const r = await el.js(`const v = args[0], o = [...this.options].find((o) => o.value === v || o.label === v || o.text.trim() === v);
      if (!o) return { options: [...this.options].slice(0, 30).map((o) => o.text.trim()) };
      this.value = o.value; this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true }));
      return { now: this.selectedOptions[0]?.text.trim(), ok: this.value === o.value };`, value);
    if (r.options) throw new Err('not_found', `No option "${value}" in ${target}. Its options: ${r.options.map((o) => quote(o, 40)).join(', ') || 'none'}.`);
    return `filled ${target}${r.ok ? '' : `\nThe page changed it back: it is on ${JSON.stringify(r.now)}.`}`;
  }
  if (how === 'set') {   // pickers: typed text means nothing to them, the value is set as their own popup would
    acted('text');
    const now = await el.js(`const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(this, args[0]);
      this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true })); return [this.value, this.type];`, value);
    if (now[0] !== value) throw new Err('bad_args', `${target} is a ${now[1]} field and did not accept ${JSON.stringify(value)}; it holds ${JSON.stringify(now[0])}. Formats: date 2026-12-31, time 14:30, month 2026-12, week 2026-W52, datetime-local 2026-12-31T14:30, color #rrggbb, range a number.`);
    return `filled ${target}`;
  }
  const { secret } = await enter(tab, el, { select: true });
  if (value === '') await pressKey(tab, 'Delete'); else await tab.orDialog(tab.send('Input.insertText', { text: value }));
  return `filled ${target}${await verifyText(el, value, secret, true)}`;
}

/** Add text at the cursor of the focused field, or of target after focusing it. */
export async function type(tab, text, target) {
  tab.noDialog();
  const el = target ? await find(tab, target) : await focused(tab);
  let f = target ? await enter(tab, el) : null, note = '';
  if (!target) {
    f = el && await el.js(`${SECRET} return { secret, frame: isFrame(this), takes: this.isContentEditable || /^(input|textarea)$/.test(this.localName) };`);
    acted(f?.secret ? 'secret' : 'text');
    if (f?.frame) note = '\nThe focus is inside a frame whose field cannot be read back from here: check it with snapshot.';
    else if (!f?.takes) throw new Err('not_focusable', `Nothing that takes text has the focus${f ? ` (it is on ${await el.js('return brief(this);')})` : ''}, so nothing was typed. Give a target, or click into the field first; for keyboard shortcuts use press.`);
  }
  await tab.orDialog(tab.send('Input.insertText', { text }));
  return `typed ${text.length} chars${note || await verifyText(el, text, f.secret, false)}`;
}

/** The element with the keyboard focus, wherever on the tab it is; null if the page itself has it. */
async function focused(tab, page = tab.frames.own) {
  const { result } = await tab.send('Runtime.evaluate', { expression: script('const a = deepActive(); return a && a !== document.body ? a : null;'), contextId: page.contextId }, undefined, page.session);
  if (!result?.objectId) return null;
  const el = new El(tab, result.objectId, page.session, 'the focused element');
  const inner = await el.js('return isFrame(this);') ? await pageInside(el) : null;
  return inner ? focused(tab, inner) : el;
}

export async function press(tab, combo) {
  tab.noDialog();
  const parts = combo.split('+').map((s) => s.trim()).filter(Boolean);
  const key = parts.pop() ?? '+';
  let modifiers = 0;
  for (const m of parts) { if (!MODS[m]) throw new Err('bad_key', `Unknown modifier ${m}`); modifiers |= MODS[m]; }
  const activates = ACTIVATES.has(key);
  return perform(tab, await focused(tab), `pressed ${combo}`, async ({ ready, sent }) => { await ready(); sent(); await pressKey(tab, key, modifiers); }, (o) => {
    const did = effects(o);
    if (did || o.loaded || o.dialog) return did;
    if (o.kind === 'toggle' && o.is !== null && o.is !== o.was) return `The focused control is now ${o.is ? 'checked' : 'unchecked'}.`;
    if (o.refocused) return `The focus is now on ${o.refocused}.`;
    return activates && !o.other ? 'Nothing on the page changed within 1 s.' : '';
  }, { noEffectMs: activates ? 1000 : 250 });
}

// ---- files -------------------------------------------------------------------------------------------------------
/** Attach files to a file input, or through the button a page shows in its place. */
export async function upload(tab, target, files) {
  const el = await find(tab, target);
  const direct = await el.js('return this.localName === "input" && this.type === "file";');
  let input = direct ? el : null, how = `to ${target}`, taken = null;
  return perform(tab, el, '', async ({ ready, sent }) => {
    if (!input) {
      // Many pages only take a file through the chooser their own button opens (YouTube Studio's thumbnail), so the
      // button is clicked with Chrome told to hand the chooser over instead of showing it.
      const c = await chooser(tab, async () => { await mouse(tab, 'mouseMoved', await el.point()); acted(); await pressMouse(tab, await el.point()); });
      if (!c) throw new Err('no_file_chooser', `${target} is not a file input, and clicking it opened no file chooser within 3 s. It was clicked once; nothing was attached. Target the file input itself, or the button that opens the chooser (take a snapshot to see what the click showed).`);
      if (c.backendNodeId == null) throw new Err('no_file_chooser', `${target} opened a file picker that belongs to no file input (the page asked for it in script), which cannot be given files. Nothing was attached.`);
      if (c.mode === 'selectSingle' && files.length > 1) throw new Err('bad_args', `The file chooser ${target} opened takes one file; ${files.length} were given. Nothing was attached.`);
      input = new El(tab, (await tab.send('DOM.resolveNode', { backendNodeId: c.backendNodeId }, undefined, c.session)).object.objectId, c.session, target);
      how = `through the file chooser that ${target} opened`;
    }
    const before = await input.js('return { multiple: this.multiple, accept: this.accept, disabled: this.disabled };');
    if (before.disabled) throw new Err('not_editable', `The file input is disabled, so nothing was attached.`);
    if (files.length > 1 && !before.multiple) throw new Err('bad_args', `${target} takes one file; ${files.length} were given. Nothing was attached.`);
    await ready(); sent();
    await input.send('DOM.setFileInputFiles', { files });
    taken = await input.js(`const wanted = this.accept.toLowerCase().split(',').map((a) => a.trim()).filter(Boolean);
      const fits = (f) => !wanted.length || !f.type || wanted.some((a) => a[0] === '.' ? f.name.toLowerCase().endsWith(a) : a.endsWith('/*') ? f.type.startsWith(a.slice(0, -1)) : a === f.type);
      return { accept: this.accept, odd: [...this.files].filter((f) => !fits(f)).map((f) => f.name) };`).catch(() => null);
    return `attached ${files.length} file(s) ${how}`;
  }, (o) => {
    const odd = taken?.odd.length ? `This input asks for ${JSON.stringify(taken.accept)}, which ${taken.odd.map((n) => JSON.stringify(n)).join(', ')} is not: the page may refuse it, or another input is the right one.` : '';
    const did = effects(o) || (o.loaded || o.dialog ? '' : o.other ? 'The page sent a request (see network) but shows nothing new yet.'
      : `The input holds the file, but the page has shown no reaction to it within 3 s. That is normal in a form that sends it later; on a page that should show a preview or start uploading, it did not take the file${direct ? ': attach it through the button that opens the file chooser instead' : ', and this is not the button for it: look at the page (snapshot) for another one'}.`);
    return [odd, did].filter(Boolean).join('\n');
  }, { noEffectMs: 3000, capMs: 4000 });
}

/** Click something and catch the file chooser it opens: { backendNodeId, mode, session }, or null after 3 s. */
async function chooser(tab, act) {
  const sessions = tab.frames.sessions();
  let got; const opened = new Promise((resolve) => { got = resolve; });
  const off = tab.onAny('Page.fileChooserOpened', (p, session) => got({ ...p, session }));
  try {
    for (const s of sessions) await tab.send('Page.setInterceptFileChooserDialog', { enabled: true }, undefined, s).catch(() => {});
    await act();
    return await Promise.race([opened, pause(3000).then(() => null)]);
  } finally {
    off();
    for (const s of sessions) tab.tidy('Page.setInterceptFileChooserDialog', { enabled: false }, s);
  }
}
