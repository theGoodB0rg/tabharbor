// Real input reaches every frame, wherever it is from.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acquire, call, rejectsWith, site } from './setup.js';

/** A task with one tab on a page: t('click', { target: '#x' }). */
async function on(url, extra) {
  const l = await acquire(1, 'frames', extra);
  await call(1, 'tab_open', { lease: l, url });
  return (tool, params = {}) => call(1, tool, { lease: l, ...params });
}

test('real clicks and typing reach frames of any origin, nested, scrolled and scaled', async () => {
  const at = (host) => site.url.replace('127.0.0.1', host), shell = (host, src, more = '') => `${at(host)}/shell?src=${encodeURIComponent(src)}${more}`;
  const pages = {
    'another site in another site, below the fold': shell('127.0.0.1', shell('localhost', `${at('x.c.localhost')}/leaf`, '&gap=400'), '&gap=1500'),
    'another origin of the same site': shell('x.a.localhost', `${at('y.a.localhost')}/leaf`, '&gap=1200'),
    'the same origin, scaled': shell('127.0.0.1', `${site.url}/leaf`, '&gap=900&style=transform:scale(.6)'),
    'another site, scaled': shell('127.0.0.1', `${at('localhost')}/leaf`, '&gap=900&style=transform:scale(.6)'),
  };
  for (const [what, url] of Object.entries(pages)) {
    const t = await on(url, { browser: 'isolated' });
    await t('wait', { text: 'Leaf button', timeoutMs: 8000 });
    const snap = await t('snapshot', { interactive: true }), ref = (name) => new RegExp(`${name}" \\[ref=(e\\d+)\\]`).exec(snap)?.[1];
    assert.ok(ref('Leaf button') && ref('Leaf name'), `${what}: read in the snapshot\n${snap}`);
    assert.match(await t('click', { target: ref('Leaf button') }), /On the page now: status "clicked, trusted true"/, `${what}: a real click`);
    assert.equal(await t('fill', { target: ref('Leaf name'), value: 'Ada' }), `filled ${ref('Leaf name')}`, `${what}: filled`);
    assert.equal(await t('type', { text: ' L.' }), 'typed 3 chars', `${what}: typed where the focus is`);
    assert.match(await t('snapshot', { interactive: true }), /Leaf name" \[ref=e\d+\] value="Ada L\."/, what);
    await assert.rejects(t('click', { target: '#b' }), (e) => { rejectsWith('not_found')(e); const sel = /use ("(?:[^"\\]|\\.)*")/.exec(e.message); assert.ok(sel, `${what}: the selector that reaches it is given: ${e.message}`); t.sel = JSON.parse(sel[1]); return true; });
    assert.match(await t('click', { target: t.sel }), /^clicked /, `${what}: and works`);
    await t('release');
  }
});
