// The life of a call: giving it up, its time limit, waiting for the user beside other calls, and why a browser is not
// reachable.
import { sleep, until } from './helpers.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { Broker } from '../src/broker.js';
import { Call } from '../src/call.js';
import { dispatch } from '../src/dispatch.js';
import { acquire, broker, call, cfg, rejectsWith, site } from './setup.js';

const timed = async (p) => { const t = Date.now(); await p; return Date.now() - t; };

test('a call given up ends at once; one still waiting for its turn never runs', async () => {
  const l = await acquire(1, 'cancel');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  const waiting = new Call(), queued = new Call(), script = new Call();
  const w = dispatch(broker, 1, 'wait', { lease: l, text: 'never there', timeoutMs: 20000 }, waiting);
  const c = dispatch(broker, 1, 'eval', { lease: l, js: 'document.title = "ran anyway"' }, queued);
  await sleep(300);
  queued.cancel('The agent gave this call up'); waiting.cancel('The agent gave this call up');
  assert.ok(await timed(Promise.all([assert.rejects(w, rejectsWith('cancelled')), assert.rejects(c, (e) => { rejectsWith('cancelled')(e); assert.match(e.message, /It had done nothing to the page/); return true; })])) < 1000);
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.title' }), 'form', 'the queued script did not run, and the tab is free again');
  const s = dispatch(broker, 1, 'eval', { lease: l, js: 'new Promise((r) => setTimeout(r, 15000))' }, script);
  await sleep(200); script.cancel('The agent gave this call up');
  assert.ok(await timed(assert.rejects(s, rejectsWith('cancelled'))) < 500, 'a script is not waited out');
});

test('a call has one time limit for all its commands together; a script can be given more', async () => {
  const b = new Broker(cfg({ commandTimeoutSeconds: 1, loadWaitSeconds: 1, defaultBrowser: 'isolated' }));
  try {
    const { lease } = await dispatch(b, 1, 'acquire', { task: 'slow' }), run = (name, p) => dispatch(b, 1, name, { lease, ...p }).then((r) => r.text);
    await run('tab_open', { url: `${site.url}/page?id=slow` });
    await assert.rejects(run('eval', { js: 'new Promise((r) => setTimeout(() => r(7), 1500))' }), (e) => { rejectsWith('outcome_unknown')(e); assert.match(e.message, /more time with timeoutMs/); return true; });
    assert.equal(await run('eval', { js: 'new Promise((r) => setTimeout(() => r(7), 1500))', timeoutMs: 5000 }), '7');
    // Each command is answered within its own second, but there are many of them.
    await run('navigate', { url: `${site.url}/hog` });
    await sleep(1300);
    const ms = await timed(run('click', { target: '#b' }).catch((e) => assert.match(e.code, /page_busy|outcome_unknown/)));
    assert.ok(ms < 5000, `the whole call ended after ${ms} ms, not after the sum of its commands`);
  } finally { await b.shutdown(); }
});

test('while the user has the tab, reading goes on, acting is refused, and cancel takes it back at once', async () => {
  const l = await acquire(1, 'with-user');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  const h = call(1, 'handoff', { lease: l, ask: 'Sign in', minutes: 1 });
  const early = call(1, 'click', { lease: l, target: 'button' }).then(() => 'clicked', (e) => e.code);   // sent before the handoff had begun
  await until(async () => [...broker.leases.get(l).tabs.values()][0].handoff, 4000, 'the handoff started');
  assert.equal(await early, 'with_user', 'a call behind the handoff does not act on the user\'s tab');
  assert.ok(await timed(call(1, 'text', { lease: l })) < 1500, 'reading does not wait for the user');
  assert.ok(await timed(call(1, 'handoff', { lease: l, cancel: true }).then((r) => assert.match(r, /handoff cancelled/))) < 1500, 'nor does cancel');
  assert.match(await h, /The handoff was ended while this call waited/);
});

test('a lease released while its page is still opening leaves nothing behind', async () => {
  const stray = []; const note = (e) => stray.push(e); process.on('unhandledRejection', note);
  try {
    for (let i = 0; i < 4; i++) {
      const l = await acquire(1, `early-${i}`, { browser: 'isolated' });
      await call(1, 'tab_open', { lease: l, url: `${site.url}/page?id=${i}` });
      const tab = [...broker.leases.get(l).tabs.values()][0], frame = `${site.url.replace('127.0.0.1', 'localhost')}/shell?src=${encodeURIComponent(`${site.url}/leaf`)}`;
      const nav = call(1, 'navigate', { lease: l, url: `${site.url}/shell?src=${encodeURIComponent(frame)}` }).catch(() => {});
      await sleep(40 * i); await call(1, 'release', { lease: l }); await nav;
      const late = tab.send('Page.enable'); await assert.rejects(late, rejectsWith('tab_gone'));   // a rejection, not a throw
    }
    await sleep(300);
    assert.deepEqual(stray.map((e) => e.message), []);
  } finally { process.off('unhandledRejection', note); }
});

test('a Chrome that turns the connection away is reported as that, by acquire and in the status alike', async () => {
  const refuses = http.createServer((q, r) => { r.writeHead(404); r.end(); });
  refuses.on('upgrade', (q, sock) => sock.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n'));
  await new Promise((r) => refuses.listen(0, '127.0.0.1', r));
  const b = new Broker(cfg({ defaultBrowser: 'x', browsers: { x: { endpoint: `ws://127.0.0.1:${refuses.address().port}/devtools/browser/abc` } } }));
  try {
    await assert.rejects(dispatch(b, 1, 'acquire', { task: 'refused' }), (e) => { rejectsWith('browser_unreachable')(e); assert.match(e.message, /Chrome refused the debugging connection \(HTTP 403 Forbidden\).*chrome:\/\/inspect\/#remote-debugging/); return true; });
    const s = b.status().browsers[0];
    assert.equal(s.connected, false); assert.match(s.failed.message, /HTTP 403/);
  } finally { await b.shutdown(); refuses.close(); }
});
