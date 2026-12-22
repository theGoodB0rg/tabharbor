// Acting on pages: finding elements, clicking, typing, uploading, and saying truthfully what happened.
import { TMP, until } from './helpers.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { acquire, broker, call, rejectsWith, site } from './setup.js';

test('refs go stale instead of pointing at a different element', async () => {
  const l = await acquire(1, 'refs');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  const snap = await call(1, 'snapshot', { lease: l });
  const ref = snap.match(/link "Next page" \[ref=(e\d+)\]/)[1];
  assert.match(snap, /iframe .*id=frame/); assert.match(snap, /heading "Page frame"/);    // same-site iframe content is included
  await call(1, 'fill', { lease: l, target: '#color', value: 'Green' });
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.getElementById("color").value' }), 'g');
  await call(1, 'click', { lease: l, target: ref });
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.title' }), 'page next');
  await assert.rejects(call(1, 'click', { lease: l, target: ref }), rejectsWith('stale_ref'));
  await assert.rejects(call(1, 'click', { lease: l, target: '#nope' }), rejectsWith('not_found'));
  await call(1, 'back', { lease: l });
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.title' }), 'form');
  await call(1, 'release', { lease: l });
});

test('confirm dialogs block explicitly; alerts never hang a task', async () => {
  const l = await acquire(1, 'dialogs');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  assert.match(await call(1, 'click', { lease: l, target: '#alert' }), /alert/);
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.title' }), 'alerted');
  assert.match(await call(1, 'click', { lease: l, target: '#confirm' }), /confirm dialog opened/);
  await assert.rejects(call(1, 'snapshot', { lease: l }), rejectsWith('dialog_open'));
  await call(1, 'dialog', { lease: l, action: 'accept' });
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.title' }), 'yes');
  await call(1, 'release', { lease: l });
});

test('a covered element is reported, not mis-clicked; alternate activation and inspection work', async () => {
  const l = await acquire(1, 'tricky');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/tricky` });
  await assert.rejects(call(1, 'click', { lease: l, target: '#covered' }), (e) => e.code === 'obscured' && /modal-backdrop/.test(e.message));
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.title' }), 'tricky', 'the overlay must not have been clicked through');
  const info = await call(1, 'inspect', { lease: l, target: '#covered' });
  assert.match(info, /selector: #covered/); assert.match(info, /listeners on element: click/); assert.match(info, /covered by <div#overlay\.modal-backdrop>/); assert.match(info, /role: button/);
  await call(1, 'click', { lease: l, target: '#covered', via: 'js' });
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.title' }), 'reached');
  await call(1, 'eval', { lease: l, js: 'document.getElementById("overlay").remove(); document.title = "tricky"' });
  await call(1, 'click', { lease: l, target: '#covered', via: 'keyboard' });
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.title' }), 'reached');
  await assert.rejects(call(1, 'click', { lease: l, target: '#fake', via: 'keyboard' }), rejectsWith('not_focusable'));
  assert.match(await call(1, 'snapshot', { lease: l, interactive: true, selectors: true }), /button "Covered" \[ref=e\d+\] sel="#covered"/);
  const audit = await call(1, 'audit', { lease: l });
  for (const rule of [/image without alt text/, /control without an accessible name[^]*#icon/, /clickable but not keyboard reachable[^]*#fake/, /heading level skipped/, /no lang attribute/]) assert.match(audit, rule);
  await call(1, 'release', { lease: l });
});

test('emulation survives a full-page screenshot and later navigation', async () => {
  const l = await acquire(1, 'emu-shot', { browser: 'isolated' });
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  await call(1, 'emulate', { lease: l, device: 'iphone-15' });
  await call(1, 'screenshot', { lease: l, fullPage: true, path: path.join(TMP, 'emu.png') });
  // screen.width is the emulated device's; innerWidth would be the 980px layout of a page without a viewport tag.
  assert.equal(await call(1, 'eval', { lease: l, js: 'screen.width' }), '393', 'the phone is back after the full-page capture');
  await call(1, 'navigate', { lease: l, url: `${site.url}/page?id=after` });
  assert.equal(await call(1, 'eval', { lease: l, js: 'screen.width' }), '393', 'and it lasts across a navigation');
  await call(1, 'emulate', { lease: l, reset: true });
  await call(1, 'screenshot', { lease: l, fullPage: true, path: path.join(TMP, 'emu2.png') });
  assert.notEqual(await call(1, 'eval', { lease: l, js: 'screen.width' }), '393');
  await call(1, 'release', { lease: l });
});

test('a click that makes its popup close itself is reported done; stale refs say nothing was done', async () => {
  const l = await acquire(1, 'self-close');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/opener` });
  await call(1, 'click', { lease: l, target: '#open' });
  await until(async () => /t2/.test(await call(1, 'tab_list', { lease: l })), 5000, 'popup adoption');
  await call(1, 'tab_select', { lease: l, tab: 't2' });
  await call(1, 'wait', { lease: l, selector: '#done' });
  const ref = (await call(1, 'snapshot', { lease: l, interactive: true })).match(/button "Continue as Ada" \[ref=(e\d+)\]/)[1];
  const out = await call(1, 'click', { lease: l, target: ref });
  assert.match(out, /^clicked e\d+/); assert.match(out, /tab then closed/);
  await until(async () => !/t2/.test(await call(1, 'tab_list', { lease: l })), 5000, 'popup gone from the lease');
  // A ref whose element has gone is refused, and the message says nothing happened.
  await call(1, 'tab_select', { lease: l, tab: 't1' });
  const linkRef = (await call(1, 'snapshot', { lease: l, interactive: true })).match(/link "Sign in" \[ref=(e\d+)\]/)[1];
  await call(1, 'eval', { lease: l, js: 'document.getElementById("open").remove()' });
  await assert.rejects(call(1, 'click', { lease: l, target: linkRef }), (e) => e.code === 'stale_ref' && /Nothing was done/.test(e.message));
  await call(1, 'release', { lease: l });
});

test('a timeout after input reached the page is outcome_unknown, a late answer arrives as a note, and a busy page reads as page_busy', async () => {
  broker.cfg.commandTimeoutSeconds = 1;       // read when the isolated browser connects
  try {
    const l = await acquire(1, 'slow-page', { browser: 'isolated' });
    await call(1, 'tab_open', { lease: l, url: `${site.url}/busy` });
    // The click is delivered, then the page blocks for 4 s: never "failed", always "check before repeating".
    await assert.rejects(call(1, 'click', { lease: l, target: '#go' }), (e) => e.code === 'outcome_unknown' && /may well have taken effect/.test(e.message) && /Check the page/.test(e.message));
    // A read on the still-blocked page changed nothing and says so.
    await assert.rejects(call(1, 'snapshot', { lease: l }), (e) => e.code === 'page_busy' && /changed nothing/.test(e.message));
    // Once the page is free, Chrome's late answer for the click is passed on.
    const note = await until(async () => { const t = await call(1, 'tab_list', { lease: l }); return /did reach the page/.test(t) && t; }, 10000, 'late-answer note');
    assert.match(note, /Note: t1: your earlier click/);
    assert.equal(await call(1, 'eval', { lease: l, js: 'document.title' }), 'done', 'the click had in fact happened');
    // Page script that runs past the limit is outcome_unknown too: it may have done its work.
    await assert.rejects(call(1, 'eval', { lease: l, js: 'const t = Date.now(); while (Date.now() - t < 2500); window.ran = 1' }), rejectsWith('outcome_unknown'));
    await call(1, 'release', { lease: l });
  } finally { broker.cfg.commandTimeoutSeconds = 30; }
});

test('fill "" clears a field; report_problem keeps text given under another name; unknown parameters list the right ones', async () => {
  const l = await acquire(1, 'small-fixes');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/page?id=clear` });
  await call(1, 'fill', { lease: l, target: '#in', value: 'abc' });
  await call(1, 'fill', { lease: l, target: '#in', value: '' });
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.getElementById("in").value' }), '');
  await assert.rejects(call(1, 'fill', { lease: l, target: '#in' }), (e) => e.code === 'bad_args' && /needs "value"/.test(e.message));
  assert.match(await call(1, 'report_problem', { lease: l, description: 'header broke CORS on a SPA', expected: 'preflights left alone' }), /recorded in/);
  const text = fs.readFileSync(path.join(process.env.TABHARBOR_HOME, 'problems.md'), 'utf8');
  assert.match(text, /\*\*What happened:\*\* header broke CORS on a SPA/); assert.match(text, /\*\*Expected:\*\* preflights left alone/);
  await assert.rejects(call(1, 'click', { lease: l, element: '#in' }), (e) => e.code === 'bad_args' && /no parameter "element"\. It takes: target, double, via/.test(e.message));
  await call(1, 'release', { lease: l });
});

test('selectors as agents write them, common parameter names, and loose device names', async () => {
  const l = await acquire(1, 'selectors');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/page?id=sel` });
  await call(1, 'fill', { lease: l, selector: '#in', value: 'a' });                    // "selector" is taken as target
  await call(1, 'click', { lease: l, target: 'text=Add' });
  await call(1, 'click', { lease: l, target: 'button:has-text("add")' });
  await call(1, 'type', { lease: l, target: '#in', text: 'b' });
  await call(1, 'click', { lease: l, target: 'body >> button >> nth=0' });
  assert.equal(await call(1, 'eval', { lease: l, expression: 'log.textContent' }), 'a;a;ab;');
  assert.match(await call(1, 'text', { lease: l, selector: 'h1' }), /^Page sel$/);
  assert.match(await call(1, 'wait', { lease: l, url: 'id=sel', timeout: 2000 }), /contains/);
  assert.match(await call(1, 'wait', { lease: l, selector: 'text=Page sel' }), /present/);
  await assert.rejects(call(1, 'click', { lease: l, target: 'div[' }), rejectsWith('bad_selector'));
  assert.match(await call(1, 'emulate', { lease: l, device: 'iPhone 14' }), /iphone-15 \(the closest preset to "iPhone 14"\)/);
  await call(1, 'emulate', { lease: l, reset: true });
  await call(1, 'release', { lease: l });
});

test('a click the page ignores says so; a delayed menu is caught by changes; holding two leases names them', async () => {
  const l = await acquire(1, 'effects');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/menu` });
  assert.match(await call(1, 'click', { lease: l, target: '#inert' }), /No effect within 1 s/);
  assert.doesNotMatch(await call(1, 'click', { lease: l, target: '#field' }), /No effect/, 'form fields are not judged');
  await call(1, 'snapshot', { lease: l, interactive: true });
  assert.doesNotMatch(await call(1, 'click', { lease: l, target: '#new' }), /No effect/);
  const diff = await call(1, 'snapshot', { lease: l, interactive: true, changes: true });
  assert.match(diff, /menuitem "Folder"/); assert.match(diff, /menuitem "File upload"/);
  const l2 = await acquire(1, 'second-task');
  await assert.rejects(call(1, 'snapshot', {}), (e) => e.code === 'ambiguous_lease' && e.message.includes(`"effects" ${l}`) && e.message.includes(`"second-task" ${l2}`));
  await call(1, 'release', { lease: l2 });
  await call(1, 'release', { lease: l });
});

test('a field whose app did not take the typed text says so; wait url takes a * pattern for the whole address', async () => {
  const l = await acquire(1, 'appfield');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/appfield` });
  assert.equal(await call(1, 'type', { lease: l, target: '#synced', text: 'hello' }), 'typed 5 chars');
  assert.equal(await call(1, 'fill', { lease: l, target: '#synced', value: 'bye' }), 'filled #synced');
  assert.match(await call(1, 'type', { lease: l, target: '#stuck', text: 'thanks' }), /typed 6 chars\nThe page's app does not hold what this field shows: the field shows "thanks", the app holds "".+fill ""/);
  assert.match(await call(1, 'fill', { lease: l, target: '#stuck', value: 'x' }), /filled #stuck\nThe page's app does not hold/);
  assert.match(await call(1, 'wait', { lease: l, url: '*/appfield' }), /url matches "\*\/appfield"/);
  assert.match(await call(1, 'wait', { lease: l, url: 'appfield' }), /url contains/);
  await assert.rejects(call(1, 'wait', { lease: l, url: '*/app', timeoutMs: 500 }), (e) => e.code === 'timeout' && /must match the whole address/.test(e.message));
  await call(1, 'release', { lease: l });
});
