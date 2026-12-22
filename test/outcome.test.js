// What an action reports is what the page did: a control that did not change, a field that did not take the text, a file
// the page ignored are never reported as plain success.
import { TMP } from './helpers.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { acquire, call, rejectsWith, site } from './setup.js';

/** A task with one tab on a fixture page: t('click', { target: '#x' }). */
async function on(page, extra) {
  const l = await acquire(1, 'outcome', extra);
  await call(1, 'tab_open', { lease: l, url: /^http/.test(page) ? page : `${site.url}${page}` });
  return Object.assign((tool, params = {}) => call(1, tool, { lease: l, ...params }), { js: (js) => call(1, 'eval', { lease: l, js }) });
}

test('checkboxes, switches and radio buttons: the result says what state they are in now, however they were clicked', async () => {
  const t = await on('/controls');
  assert.match(await t('click', { target: '#native' }), /^clicked #native\nIt is now checked\.$/);
  assert.match(await t('click', { target: '#native', via: 'keyboard' }), /via keyboard\nIt is now unchecked\.$/, 'Space, not Enter');
  assert.equal(await t.js('document.title'), 'controls', 'the keyboard click did not submit the form');
  assert.match(await t('click', { target: '#native', via: 'js' }), /It is now checked\./);
  assert.match(await t('click', { target: '#stubborn' }), /No effect: it is still unchecked, so the page did not take the click\. Try via:"js"/);
  assert.match(await t('click', { target: '#stubbornlabel' }), /No effect: it is still unchecked/, 'a label stands for its control');
  assert.match(await t('click', { target: '#terms' }), /It is now checked\./);
  assert.match(await t('click', { target: '#switch' }), /It is now checked\./, 'a switch that takes a moment is waited for');
  assert.match(await t('click', { target: '#r2' }), /It is now checked\./);
  assert.match(await t('click', { target: '#r2' }), /It was already chosen\./);
});

test('controls a page hides from assistive technology or leaves without a name are still in the snapshot, told apart', async () => {
  const t = await on('/odd');
  const snap = await t('snapshot', { interactive: true }), ref = /switch \[ref=(e\d+)\] beside "Disclose post content"/.exec(snap)?.[1];
  assert.ok(ref, snap);
  assert.doesNotMatch(snap, /iframe|Behind a picture/, 'an empty helper frame and a control nobody can click are not');
  assert.match(await t('click', { target: ref }), /^clicked e\d+\nIt is now checked\.\nOn the page now: "Your brand"\.$/);
  const after = await t('snapshot', { interactive: true });
  assert.match(after, /switch \[ref=e\d+\] \[checked\] beside "Disclose post content"/);
  assert.match(await t('click', { target: /checkbox \[ref=(e\d+)\] beside "Your brand"/.exec(after)[1] }), /It is now checked\./);
  assert.match(await t('click', { target: '#audience' }), /^clicked #audience\nIt is still unchecked: the page opened a dialog first\.\nOn the page now: dialog "You turned on audience controls"\.$/, 'the page dimmed behind it is not news');
});

test('a late tooltip is not what a click did; an app that is loaded but still empty is waited for; leaving unsaved changes is told', async () => {
  const t = await on('/odd');
  const r = await t('click', { target: '#slow' });
  assert.doesNotMatch(r, /tooltip/); assert.match(r, /POST \/api 200/);
  await t('navigate', { url: `${site.url}/app` });
  assert.match(await t('snapshot'), /button "Compose"/);
  await t('navigate', { url: `${site.url}/unsaved` });
  await t('fill', { target: '#i', value: 'half a thought' });
  assert.match(await t('navigate', { url: `${site.url}/page?id=next` }), /asked whether to leave it with unsaved changes; the answer was yes/);
});

test('a target on a page that is still arriving is waited for; on one that has settled it is missing at once', async () => {
  const t = await on('/parts');
  assert.match(await t('click', { target: '#part' }), /^clicked #part/);
  await new Promise((r) => setTimeout(r, 700));
  const at = Date.now();
  await assert.rejects(t('click', { target: '#nowhere' }), rejectsWith('not_found'));
  assert.ok(Date.now() - at < 700, `${Date.now() - at} ms`);
});

test('a click says what it did: a message that appeared, only its own look, or nothing at all', async () => {
  const t = await on('/controls');
  assert.match(await t('click', { target: '#toast' }), /^clicked #toast\nOn the page now: alert "Draft saved"\.$/);
  assert.match(await t('click', { target: '#styled' }), /Only its own look changed \(class \+active\); nothing else on the page did\./);
  assert.match(await t('click', { target: '#dead' }), /No effect within 1 s: the page did not change/);
  assert.equal(await t('click', { target: '#inside' }), 'clicked #inside', 'a field that took the focus needs no more words');
});

test('fill and type: a field that cannot take the text is refused before anything is typed, and the text is checked after', async () => {
  const t = await on('/controls');
  await assert.rejects(t('fill', { target: '#hidden', value: 'secret plans' }), (e) => { rejectsWith('not_focusable')(e); assert.match(e.message, /#hidden is hidden, so nothing was typed\. Fields on the page that can be typed into: div\[aria-label="Message"\]/); return true; });
  assert.equal(await t.js('message.innerText'), 'Dear Ada,', 'the text did not land in the field that had the focus');
  for (const [target, why] of [['#off', /is disabled/], ['#ro', /is read-only/], ['#dead', /is not a text field/]]) await assert.rejects(t('fill', { target, value: 'x' }), (e) => { rejectsWith('not_editable')(e); assert.match(e.message, why); return true; });
  await assert.rejects(t('fill', { target: '#wrap', value: 'x' }), (e) => { assert.match(e.message, /It contains: #inside/); return true; });
  assert.equal(await t('fill', { target: '#message', value: 'Dear Bob,\nhello' }), 'filled #message');
  assert.match(await t('fill', { target: '#short', value: '123456' }), /does not hold exactly that: it now holds "1234"/);
  assert.match(await t('fill', { target: '#pw', value: 'hunter2' }), /it now holds something else, 3 chars long/, 'a secret is never echoed');
  assert.equal(await t('fill', { target: '#exp', value: '1234' }), 'filled #exp', 'the same number, written the page\'s way: 12 / 34');
  assert.equal(await t('fill', { target: '#date', value: '2026-12-31' }), 'filled #date');
  assert.equal(await t.js('document.getElementById("date").value'), '2026-12-31');
  await assert.rejects(t('fill', { target: '#date', value: '31/12/2026' }), (e) => { rejectsWith('bad_args')(e); assert.match(e.message, /date 2026-12-31/); return true; });
  await t.js('document.activeElement.blur()');
  await assert.rejects(t('type', { text: 'lost' }), (e) => { rejectsWith('not_focusable')(e); assert.match(e.message, /Nothing that takes text has the focus.*Give a target/); return true; });
  await t('click', { target: '#inside' });
  assert.equal(await t('type', { text: 'Ada' }), 'typed 3 chars');
  assert.equal(await t.js('document.getElementById("inside").value'), 'Ada');
});

test('upload says whether the page reacted to the file; a form with a file can be read back, also when it redirects', async () => {
  const t = await on('/files'), file = path.join(TMP, 'cv-ada.txt');
  fs.writeFileSync(file, 'curriculum');
  assert.match(await t('upload', { target: '#ignores', files: [file] }), /^attached 1 file\(s\) through the file chooser that #ignores opened\nThe input holds the file, but the page has shown no reaction to it within 3 s\./);
  const odd = await t('upload', { target: '#shows', files: [file] });
  assert.match(odd, /This input asks for "image\/\*", which "cv-ada\.txt" is not/); assert.match(odd, /On the page now: "Preview of cv-ada\.txt"/);
  await assert.rejects(t('upload', { target: '#cv', files: [file, file] }), rejectsWith('bad_args'));
  await t('upload', { target: '#cv', files: [file] });
  assert.match(await t('click', { target: '#send' }), /The tab is now on: page thanks/);
  const list = await t('network', { filter: '/posted' });
  assert.match(list, /^r\d+\s+302\s+POST/, 'the request that was redirected has its answer');
  assert.match(await t('network', { id: list.split(' ')[0] }), /redirected to .*\/page\?id=thanks/);
});

test('audit waits for labels that script fills in after the load', async () => {
  const t = await on('/late');
  assert.match(await t('audit'), /No structural accessibility problems found/);
});
