// Many tasks at once on one browser.
import { TMP, until } from './helpers.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { acquire, call, human, humanTab, ours, site } from './setup.js';

test('stress: 8 concurrent tasks never bleed into each other or into the human tab', async () => {
  const N = 8, ROUNDS = 12;
  const before = (await human.pages()).length;
  let shotMs = 0;
  await Promise.all(Array.from({ length: N }, async (_, i) => {
    const conn = 100 + i, lease = await acquire(conn, `stress-${i}`);
    await call(conn, 'tab_open', { lease, url: `${site.url}/page?id=${i}` });
    await call(conn, 'tab_open', { lease, url: `${site.url}/page?id=${i}b` });   // two tabs each
    await call(conn, 'tab_select', { lease, tab: 't1' });
    for (let r = 0; r < ROUNDS; r++) {
      const snap = await call(conn, 'snapshot', { lease, interactive: true });
      const input = snap.match(/textbox "name" \[ref=(e\d+)\]/)[1], button = snap.match(/button "Add" \[ref=(e\d+)\]/)[1];
      await call(conn, 'fill', { lease, target: input, value: `w${i}r${r}` });
      await call(conn, 'click', { lease, target: button });
    }
    const log = await call(conn, 'eval', { lease, js: 'document.getElementById("log").textContent' });
    assert.equal(log, Array.from({ length: ROUNDS }, (_, r) => `w${i}r${r};`).join(''), `task ${i} log corrupted`);
    assert.equal(await call(conn, 'eval', { lease, js: 'document.title' }), `page ${i}`);
    assert.equal(await call(conn, 'eval', { lease, tab: 't2', js: 'document.getElementById("log").textContent' }), '', `task ${i} second tab was touched`);
    const t0 = Date.now(); await call(conn, 'screenshot', { lease, path: path.join(TMP, `shot-${i}.png`) }); shotMs = Math.max(shotMs, Date.now() - t0);
    assert.ok(fs.statSync(path.join(TMP, `shot-${i}.png`)).size > 2000);
    if (i === 0) {   // a full-page capture is taller than the viewport one, and the viewport is restored afterwards
      const h = (f) => fs.readFileSync(f).readUInt32BE(20), inner = () => call(conn, 'eval', { lease, js: 'innerHeight' });
      const before = await inner();
      await call(conn, 'eval', { lease, js: 'document.body.style.height = "3000px"' });
      await call(conn, 'screenshot', { lease, fullPage: true, path: path.join(TMP, 'full.png') });
      assert.ok(h(path.join(TMP, 'full.png')) > h(path.join(TMP, 'shot-0.png')) * 1.5, 'full page capture is taller');
      assert.equal(await inner(), before, 'viewport restored after a full page capture');
    }
    await call(conn, 'release', { lease });
  }));
  await until(async () => (await ours()) === 0, 5000, 'task tabs to finish closing');
  console.log(`slowest concurrent screenshot: ${shotMs}ms`);
  const pages = await human.pages();
  assert.equal(pages.length, before, 'every task tab was cleaned up and nothing else was closed');
  assert.equal(pages.find((p) => p.targetId === humanTab).url, `${site.url}/page?id=human`, 'the human tab was never navigated');
  const { sessionId } = await human.send('Target.attachToTarget', { targetId: humanTab, flatten: true });
  const r = await human.send('Runtime.evaluate', { expression: 'document.getElementById("log").textContent' }, sessionId);
  assert.equal(r.result.value, '', 'the human tab was never typed into');
});
