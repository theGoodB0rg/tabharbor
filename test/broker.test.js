// In-process tests of ownership, concurrency and cleanup against a real Chrome.
import { CHROME_ARGS, TMP, cleanupTmp, outsider, profileDir, sleep, startProxy, startSite, until } from './helpers.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { after, afterEach, before, test } from 'node:test';
import { Broker } from '../src/broker.js';
import { dispatch } from '../src/tools.js';
import { findChrome } from '../src/config.js';

const cfg = (extra = {}) => ({
  defaultBrowser: 'main', chromePath: null, pythonPath: 'no-such-python', leaseTtlMinutes: 15, maxTabsPerLease: 10, notifyOnHandoff: false, handoffMaxMinutes: 60, isolated: { headless: !process.env.TH_HEADED, args: ['--site-per-process'], proxyBypassList: '<-loopback>' },
  browsers: { main: { userDataDir: profileDir('main'), args: CHROME_ARGS }, second: { userDataDir: profileDir('second'), args: CHROME_ARGS } }, ...extra,
});
const wsOf = (name) => { const [port, p] = fs.readFileSync(path.join(profileDir(name), 'DevToolsActivePort'), 'utf8').trim().split('\n'); return `ws://127.0.0.1:${port}${p}`; };
const rejectsWith = (code) => (e) => { assert.equal(e.code, code, `expected ${code}, got ${e.code}: ${e.message}`); return true; };

let site, broker, human, humanTab;
const call = (conn, name, params) => dispatch(broker, conn, name, params).then((r) => r.text);
const acquire = async (conn, task, extra) => (await dispatch(broker, conn, 'acquire', { task, ...extra })).lease;

before(async () => {
  site = await startSite();
  broker = new Broker(cfg());
  const l = await acquire(1, 'warmup');            // launches Chrome
  await call(1, 'release', { lease: l });
  human = await outsider(wsOf('main'));
  humanTab = await human.open(`${site.url}/page?id=human`);   // stands in for the user's own tab
});
after(async () => {
  human?.close();
  const ws = wsOf('main');
  await broker.shutdown();
  for (const w of [ws, ...['second'].filter((n) => fs.existsSync(path.join(profileDir(n), 'DevToolsActivePort'))).map(wsOf)]) {
    try { const o = await outsider(w); o.send('Browser.close').catch(() => {}); await sleep(300); o.close(); } catch {}
  }
  site.close();
  await sleep(500); cleanupTmp();
});

// A failing test must not leave leases behind for the next one.
afterEach(async () => {
  for (const id of [...broker.leases.keys()]) await broker.release(id, 'test cleanup');
  await until(async () => (await ours()) === 0, 8000, 'all task tabs closed');
});
// Tabs on the fixture site other than the human's: everything tasks have open in the shared browser.
const ours = async () => (await human.pages()).filter((p) => p.url.startsWith(site.url) && p.targetId !== humanTab).length;

test('a lease sees and controls only its own tabs', async () => {
  const a = await acquire(1, 'a'), b = await acquire(2, 'b');
  await call(1, 'tab_open', { lease: a, url: `${site.url}/page?id=A` });
  await call(2, 'tab_open', { lease: b, url: `${site.url}/page?id=B` });
  assert.match(await call(1, 'tab_list', { lease: a }), /page A/);
  assert.doesNotMatch(await call(1, 'tab_list', { lease: a }), /page B|human/);
  // Both call their tab "t1"; the name resolves inside the caller's lease only.
  assert.equal(await call(1, 'eval', { lease: a, tab: 't1', js: 'document.title' }), 'page A');
  assert.equal(await call(2, 'eval', { lease: b, tab: 't1', js: 'document.title' }), 'page B');
  // Raw browser target ids are not an address anyone can use.
  await assert.rejects(call(1, 'eval', { lease: a, tab: humanTab, js: '1' }), rejectsWith('tab_gone'));
  await assert.rejects(call(1, 'tab_close', { lease: a, tab: humanTab }), rejectsWith('tab_gone'));
  // Without an explicit lease a client gets its own, never somebody else's.
  assert.equal(await call(2, 'eval', { js: 'document.title' }), 'page B');
  await assert.rejects(call(3, 'eval', { js: '1' }), rejectsWith('no_lease'));
  await call(1, 'release', { lease: a }); await call(2, 'release', { lease: b });
  await assert.rejects(call(1, 'tab_list', { lease: a }), rejectsWith('no_lease'));
});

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

test('a tab closed from outside fails explicitly and is never replaced by another tab', async () => {
  const l = await acquire(1, 'gone');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/page?id=keep` });
  await call(1, 'tab_open', { lease: l, url: `${site.url}/page?id=doomed` });
  const doomed = (await human.pages()).find((p) => p.url.endsWith('id=doomed')).targetId;
  await human.send('Target.closeTarget', { targetId: doomed });
  await sleep(300);
  await assert.rejects(call(1, 'eval', { lease: l, js: 'document.title' }), rejectsWith('no_tab'));          // current was t2; not re-pointed at t1
  await assert.rejects(call(1, 'eval', { lease: l, tab: 't2', js: '1' }), rejectsWith('tab_gone'));
  assert.equal(await call(1, 'eval', { lease: l, tab: 't1', js: 'document.title' }), 'page keep', 'data output stays exact');
  assert.match(await call(1, 'tab_list', { lease: l }), /Note: Tab t2 is gone/);
  await call(1, 'release', { lease: l });
});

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

test('popups belong to the lease that opened them and are cleaned up with it', async () => {
  const l = await acquire(1, 'popup');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  await call(1, 'click', { lease: l, target: '#popup' });
  await until(async () => /t2/.test(await call(1, 'tab_list', { lease: l })), 5000, 'popup adoption');
  assert.equal(await call(1, 'eval', { lease: l, tab: 't2', js: 'document.title' }), 'page popup');
  assert.equal(await ours(), 2);
  await call(1, 'release', { lease: l });
  await until(async () => (await ours()) === 0, 5000, 'popup cleanup');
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

test('taking over an open tab is explicit, guarded, and hands the tab back; tasks can see each other\'s activity', async () => {
  const a = await acquire(1, 'taker'), b = await acquire(2, 'other');
  // The human's tab is visible in the browser-wide list as free, and can be taken on request.
  assert.match(await call(1, 'tabs_all', { lease: a }), /free\s+\S.*page human/);
  assert.match(await call(1, 'tab_take', { lease: a, match: 'id=human' }), /took over t1: page human[^]*left open/);
  assert.equal(await call(1, 'eval', { lease: a, js: 'document.title' }), 'page human');
  assert.match(await call(2, 'tabs_all', { lease: b }), /task "taker"\s+\S.*page human/);
  // A tab another task is using is refused unless stolen on purpose; the loser is told, not silently broken.
  await assert.rejects(call(2, 'tab_take', { lease: b, match: 'id=human' }), rejectsWith('tab_held'));
  assert.match(await call(2, 'tab_take', { lease: b, match: 'id=human', steal: true }), /took over t1/);
  await assert.rejects(call(1, 'eval', { lease: a, tab: 't1', js: '1' }), (e) => e.code === 'tab_gone' && /taken over by task "other"/.test(e.message));
  // Awareness: same-site warning once, and an activity log that never contains what was typed.
  const opened = await call(1, 'tab_open', { lease: a, url: `${site.url}/form` });
  assert.match(opened, /Note: task "other" is also working on 127\.0\.0\.1/);
  await call(1, 'fill', { lease: a, target: '#name', value: 'hunter2-secret' });
  assert.doesNotMatch(await call(1, 'navigate', { lease: a, url: `${site.url}/page?id=again` }), /also working on/);
  const activity = await call(2, 'activity', { lease: b });
  assert.match(activity, /"taker" on main/); assert.match(activity, /you \("other"\)/);
  assert.match(activity, /"taker": fill #name \(14 chars\)/); assert.doesNotMatch(activity, /hunter2/);
  assert.match(await call(9, 'activity', {}), /Active tasks \(2\)/, 'readable without holding a lease');
  // Releasing hands a borrowed tab back instead of closing it.
  await call(2, 'release', { lease: b }); await call(1, 'release', { lease: a });
  await sleep(500);
  assert.ok((await human.pages()).some((p) => p.targetId === humanTab), 'the human tab survives being taken over and released');
});

test('devtools: console, network log with bodies, and script injection that survives navigation', async () => {
  const l = await acquire(1, 'devtools');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/dev` });
  await call(1, 'wait', { lease: l, text: '', selector: 'title', timeoutMs: 5000 });
  await until(async () => (await call(1, 'eval', { lease: l, js: 'document.title' })) === 'api true', 5000, 'fetch to finish');
  const log = await call(1, 'console', { lease: l });
  assert.match(log, /\[log\] hello dev \{a: 1\}/); assert.match(log, /\[error\] bad thing/); assert.match(log, /\[exception\] Error: boom/);
  assert.doesNotMatch(await call(1, 'console', { lease: l, level: 'error' }), /hello dev/);
  const net = await call(1, 'network', { lease: l, filter: '/api' });
  const id = net.match(/^(r\d+)\s+200\s+POST\s+fetch/m)[1];
  const detail = await call(1, 'network', { lease: l, id });
  assert.match(detail, /request body:\npayload-123/); assert.match(detail, /response body:\n\{"ok":true,"secret":"body-marker"\}/); assert.match(detail, /content-type: application\/json/i);
  assert.match(await call(1, 'network', { lease: l }), /document\s+\S+\s+http.*\/dev/);
  await call(1, 'inject', { lease: l, js: 'window.__injected = (window.__injected || 0) + 1' });
  assert.equal(await call(1, 'eval', { lease: l, js: 'window.__injected' }), '1');
  await call(1, 'navigate', { lease: l, url: `${site.url}/page?id=after` });
  assert.equal(await call(1, 'eval', { lease: l, js: 'window.__injected' }), '1', 'injected script ran again on the new page');
  await call(1, 'inject', { lease: l, remove: true });
  await call(1, 'reload', { lease: l });
  assert.equal(await call(1, 'eval', { lease: l, js: 'String(window.__injected)' }), 'undefined');
  await call(1, 'release', { lease: l });
});

test('security policy: blocked sites, URL schemes, hidden credentials, strict arguments, take-over switch', async () => {
  const host = new URL(site.url).hostname;
  const strict = new Broker(cfg({ blockedSites: ['blocked.example'], allowTakeover: false }));
  const s = (name, p) => dispatch(strict, 1, name, p).then((r) => r.text);
  const l = (await dispatch(strict, 1, 'acquire', { task: 'policy' })).lease;
  await assert.rejects(s('tab_open', { lease: l, url: 'https://www.blocked.example/login' }), rejectsWith('blocked_site'));
  await assert.rejects(s('tab_open', { lease: l, url: 'chrome://settings' }), rejectsWith('blocked_url'));
  strict.cfg.allowBrowserPages = true;                                                // a setting, not a wall
  assert.match(await s('tab_open', { lease: l, url: 'chrome://version' }), /chrome:\/\/version/);
  strict.cfg.allowBrowserPages = false;
  await s('tab_open', { lease: l, url: `${site.url}/dev` });
  await assert.rejects(s('navigate', { lease: l, url: 'javascript:alert(1)' }), rejectsWith('blocked_url'));
  await assert.rejects(s('navigate', { lease: l, url: 'blocked.example' }), rejectsWith('blocked_site'));
  await assert.rejects(s('tab_take', { lease: l, match: 'id=human' }), rejectsWith('takeover_disabled'));
  await assert.rejects(s('click', { lease: l, target: { evil: 1 } }), rejectsWith('bad_args'));
  await assert.rejects(s('click', { lease: l, target: 'a', nonsense: true }), rejectsWith('bad_args'));
  await assert.rejects(s('click', { lease: l, target: 'a', via: 'telepathy' }), rejectsWith('bad_args'));
  // Credentials sent with a request are reported as present but not shown.
  await s('eval', { lease: l, js: `fetch('/api', { headers: { Authorization: 'Bearer super-secret-token' } }).then((r) => r.text())` });
  const id = (await s('network', { lease: l, filter: '/api' })).match(/^(r\d+)\s+200\s+GET/m)[1];
  const detail = await s('network', { lease: l, id });
  assert.match(detail, /Authorization: \(hidden, 25 chars\)/i); assert.doesNotMatch(detail, /super-secret-token/);
  await strict.shutdown();
  // A tab that drifts onto a blocked site can be navigated away from but not acted on.
  const drift = new Broker(cfg({ blockedSites: [host] }));
  const d = (await dispatch(drift, 1, 'acquire', { task: 'drift' })).lease;
  await dispatch(drift, 1, 'tab_open', { lease: d });
  drift.cfg.blockedSites = [];
  await dispatch(drift, 1, 'navigate', { lease: d, url: `${site.url}/form` });
  drift.cfg.blockedSites = [host];
  await assert.rejects(dispatch(drift, 1, 'snapshot', { lease: d }), rejectsWith('blocked_site'));
  await assert.rejects(dispatch(drift, 1, 'eval', { lease: d, js: 'document.cookie' }), rejectsWith('blocked_site'));
  await dispatch(drift, 1, 'navigate', { lease: d, url: 'about:blank' });
  await drift.shutdown();
});

test('audit log: every call is recorded with its outcome; passwords and lease ids are not', async () => {
  const file = path.join(process.env.TABHARBOR_HOME, 'audit.log');
  const mark = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').length : 0;
  const l = await acquire(1, 'audited');
  // Before any tab exists the fill reaches no field, so its target decides: a password field's value is not logged.
  await assert.rejects(call(1, 'fill', { lease: l, target: 'input[type=password]', value: 'no-tab-secret' }), rejectsWith('no_tab'));
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  await call(1, 'snapshot', { lease: l, interactive: true });                       // read-only work is logged too
  await call(1, 'fill', { lease: l, target: '#name', value: 'Ada Lovelace' });
  await call(1, 'fill', { lease: l, target: '#pw', value: 'correct-horse-battery' });
  await call(1, 'eval', { lease: l, js: 'document.getElementById("pw").focus()' });
  await call(1, 'type', { lease: l, text: 'typed-secret' });
  // A field named for a one-time code is a secret field too; a credential written into eval code is masked.
  await call(1, 'eval', { lease: l, js: `document.body.insertAdjacentHTML('beforeend', '<input id="code" name="otp">'); 1` });
  await call(1, 'fill', { lease: l, target: '#code', value: '493817' });
  await call(1, 'eval', { lease: l, js: `({ user: 'ada', password: 'eval-secret-1' }).user` });
  await assert.rejects(call(1, 'click', { lease: l, target: '#nope' }), rejectsWith('not_found'));
  await assert.rejects(call(1, 'navigate', { lease: l, url: 'chrome://settings' }), rejectsWith('blocked_url'));
  await call(1, 'release', { lease: l });
  const text = fs.readFileSync(file, 'utf8').slice(mark), rows = text.trim().split('\n').map((x) => JSON.parse(x));
  const tools = rows.filter((r) => r.task === 'audited').map((r) => r.event || `${r.tool}:${r.ok ? 'ok' : r.error}`);
  assert.deepEqual(tools, ['lease acquired', 'acquire:ok', 'fill:no_tab', 'tab_open:ok', 'snapshot:ok', 'fill:ok', 'fill:ok', 'eval:ok', 'type:ok', 'eval:ok', 'fill:ok', 'eval:ok', 'click:not_found', 'navigate:blocked_url', 'lease ended', 'release:ok']);
  assert.match(text, /"value":"Ada Lovelace"/, 'ordinary input is recorded in full');
  assert.match(text, /"value":"\(secret field, 21 chars\)"/); assert.match(text, /"text":"\(secret field, 12 chars\)"/);
  assert.match(text, /"value":"\(secret field, 13 chars\)"/); assert.match(text, /"value":"\(secret field, 6 chars\)"/);
  assert.match(text, /password: '\(masked\)'/);
  assert.doesNotMatch(text, /correct-horse|typed-secret|no-tab-secret|493817|eval-secret-1/, 'secrets never reach the log');
  assert.doesNotMatch(text, new RegExp(l), 'full lease ids are credentials and are not logged');
  assert.ok(rows.every((r) => r.at && (r.event || typeof r.ms === 'number')));
  const fillRow = rows.find((r) => r.tool === 'fill' && r.ok);
  assert.equal(fillRow.tab, 't1'); assert.match(fillRow.url, /\/form$/);
});

// Several profiles in one running Chrome need real windows, so this runs only with TH_HEADED=1.
test('two profiles open in the same Chrome: each task works in the profile it asked for', { skip: !process.env.TH_HEADED }, async () => {
  spawn(findChrome(), [`--user-data-dir=${profileDir('main')}`, '--profile-directory=Profile 2', 'about:blank'], { detached: true, stdio: 'ignore' }).unref();
  const localState = path.join(profileDir('main'), 'Local State');
  await until(() => { try { return 'Profile 2' in JSON.parse(fs.readFileSync(localState, 'utf8')).profile.info_cache; } catch { return false; } }, 30000, 'Chrome to register the second profile');
  await assert.rejects(acquire(1, 'nope', { profile: 'No Such Profile' }), rejectsWith('unknown_profile'));
  const first = await acquire(1, 'in-default', { profile: 'Default' }), second = await acquire(2, 'in-second', { profile: 'Profile 2' });
  await call(1, 'tab_open', { lease: first, url: `${site.url}/cookie` });
  await call(1, 'eval', { lease: first, js: 'document.cookie = "who=default-profile; path=/"' });
  assert.match(await call(2, 'tab_open', { lease: second, url: `${site.url}/cookie` }), /opened t1/);
  assert.equal(await call(2, 'eval', { lease: second, js: 'document.title' }), 'none', 'the second profile has its own cookies');
  await call(2, 'eval', { lease: second, js: 'document.cookie = "who=second-profile; path=/"' });
  await call(1, 'reload', { lease: first }); await call(2, 'reload', { lease: second });
  assert.equal(await call(1, 'eval', { lease: first, js: 'document.title' }), 'who=default-profile');
  assert.equal(await call(2, 'eval', { lease: second, js: 'document.title' }), 'who=second-profile');
  const all = await call(1, 'tabs_all', { lease: first });
  assert.match(all, /you \(t1\)\s+\S.*who=default-profile/); assert.match(all, /task "in-second"\s+\S.*who=second-profile/);
  assert.match(await call(2, 'activity', { lease: second }), /you \("in-second"\) on main \/ /);
  await call(1, 'release', { lease: first }); await call(2, 'release', { lease: second });
});

test('report_problem stores the description together with the task\'s recent audited actions', async () => {
  const file = path.join(process.env.TABHARBOR_HOME, 'problems.md');
  const l = await acquire(1, 'reporter');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  await assert.rejects(call(1, 'click', { lease: l, target: '#nope' }), rejectsWith('not_found'));
  assert.match(await call(1, 'report_problem', { lease: l, what: 'click said not_found for a button I can see', expected: 'the click to work' }), /recorded in/);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /task: reporter/); assert.match(text, /\*\*What happened:\*\* click said not_found/); assert.match(text, /\*\*Expected:\*\* the click to work/);
  assert.match(text, /click target="#nope".*→ not_found/, 'the failing action is in the attached trail');
  await call(1, 'release', { lease: l });
});

test('snapshot scoping and diffing cut tokens: within a region, and changes-only', async () => {
  const l = await acquire(1, 'snap');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  const full = await call(1, 'snapshot', { lease: l });
  const scoped = await call(1, 'snapshot', { lease: l, within: '#color' });
  assert.ok(scoped.length < full.length, 'within is smaller than the full page');
  assert.match(scoped, /\(within #color\)/); assert.match(scoped, /Red|Green/); assert.doesNotMatch(scoped, /Next page/);
  await call(1, 'snapshot', { lease: l });                                            // establish a baseline
  await call(1, 'eval', { lease: l, js: 'document.querySelector("h1,div,body").insertAdjacentHTML("afterbegin", "<button>Fresh Button</button>")' });
  const diff = await call(1, 'snapshot', { lease: l, changes: true });
  assert.match(diff, /changes since last snapshot/); assert.match(diff, /Fresh Button/); assert.doesNotMatch(diff, /Agree/);
  await call(1, 'release', { lease: l });
});

test('snapshot within: of several matches the first visible one with text is read, and iframes outside the region are left out', async () => {
  const l = await acquire(1, 'within');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  await call(1, 'eval', { lease: l, js: `document.body.insertAdjacentHTML('beforeend',
    '<div class="box"></div><iframe src="about:blank"></iframe><section><div class="box" hidden><p>Hidden text</p></div><div class="box"><p>Twenty results here</p></div></section>')` });
  const snap = await call(1, 'snapshot', { lease: l, within: '.box' });
  assert.match(snap, /3 elements match; this is match 3, the first that is visible and has text/);
  assert.match(snap, /Twenty results here/); assert.doesNotMatch(snap, /iframe|Hidden text/);
  assert.match(await call(1, 'snapshot', { lease: l, within: '.box >> nth=0' }), /this region is empty/);
  await call(1, 'release', { lease: l });
});

test('wait: a timeout says what the page did contain', async () => {
  const l = await acquire(1, 'wait');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  await call(1, 'eval', { lease: l, js: `for (let i = 0; i < 3; i++) document.body.append(document.createElement('yt-lockup'))` });
  await assert.rejects(call(1, 'wait', { lease: l, selector: 'ytd-video.card', timeoutMs: 300 }),
    (e) => e.code === 'timeout' && /matches 0 element/.test(e.message) && /\.card 0/.test(e.message) && /yt-lockup 3/.test(e.message));
  await assert.rejects(call(1, 'wait', { lease: l, text: 'NEXT PAGE', timeoutMs: 300 }), (e) => /different capitalisation/.test(e.message));
  await call(1, 'release', { lease: l });
});

test('release keep hands a tab to the user: left open and free; a missing lease is told apart from no lease', async () => {
  const l = await acquire(null, 'handoff', { detached: true });
  await assert.rejects(call(7, 'tab_list', {}), (e) => e.code === 'no_lease' && /"handoff"/.test(e.message) && /Do not acquire again/.test(e.message));
  await call(1, 'tab_open', { lease: l, url: `${site.url}/page?id=keep` });
  await call(1, 'tab_open', { lease: l, url: `${site.url}/page?id=drop` });
  await assert.rejects(call(1, 'release', { lease: l, keep: ['t9'] }), rejectsWith('tab_gone'));   // nothing let go on a typo
  assert.match(await call(1, 'release', { lease: l, keep: ['t1'] }), /left open for the user: t1/);
  await until(async () => !(await human.pages()).some((p) => p.url.includes('id=drop')), 5000, 'unkept tab closed');
  const kept = (await human.pages()).find((p) => p.url.includes('id=keep'));
  assert.ok(kept, 'kept tab still open');
  // Free: another task sees it as nobody's and may take it without stealing.
  const other = await acquire(1, 'later');
  assert.match(await call(1, 'tabs_all', { lease: other }), /free\s+.*page keep/);
  await call(1, 'tab_take', { lease: other, match: 'id=keep' });
  await call(1, 'release', { lease: other });
  assert.ok((await human.pages()).some((p) => p.url.includes('id=keep')), 'a taken-over kept tab is still handed back, not closed');
  await human.send('Target.closeTarget', { targetId: kept.targetId });
});

test('cross-origin iframe content is read in snapshots and driven through its own session', async () => {
  const l = await acquire(1, 'oopif', { browser: 'isolated' });
  const parent = `${site.url}/parent?src=${encodeURIComponent(site.altUrl + '/inner')}`;   // localhost child inside a 127.0.0.1 parent
  await call(1, 'tab_open', { lease: l, url: parent });
  await call(1, 'wait', { lease: l, ms: 600 });
  const snap = await call(1, 'snapshot', { lease: l, interactive: true });
  assert.match(snap, /cross-origin/, 'the iframe is marked cross-origin');
  const payRef = snap.match(/button "Pay now" \[ref=(e\d+)\]/);
  const cardRef = snap.match(/(?:textbox|searchbox) "Card number" \[ref=(e\d+)\]/);
  assert.ok(payRef && cardRef, `iframe controls should be in the snapshot:\n${snap}`);
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.querySelector("iframe").contentDocument === null ? "opaque" : "same"' }), 'opaque', 'the iframe really is cross-origin (opaque to the parent)');
  assert.match(await call(1, 'fill', { lease: l, target: cardRef[1], value: '4111 1111' }), /filled/);
  assert.match(await call(1, 'click', { lease: l, target: payRef[1] }), /cross-origin iframe/, 'a mouse click on an iframe element auto-routes across the boundary');
  const info = await call(1, 'inspect', { lease: l, target: payRef[1] });
  assert.match(info, /<button>/); assert.match(info, /inside an iframe/);
  await call(1, 'release', { lease: l });
});

test('eval returns uniform record arrays as compact rows, not repeated-key JSON', async () => {
  const l = await acquire(1, 'compact');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  const rows = await call(1, 'eval', { lease: l, js: '[{id:1,name:"Ada"},{id:2,name:"Bob"},{id:3,name:"Cy"}]' });
  assert.match(rows, /3 rows · columns \(tab-separated\): id, name/); assert.match(rows, /1\tAda/);
  assert.ok(!rows.includes('"id"'), 'keys are not repeated per row');
  assert.equal(await call(1, 'eval', { lease: l, js: '21+21' }), '42');                // scalars unchanged
  await call(1, 'release', { lease: l });
});

test('device pack: emulate a phone viewport and user agent; reset restores it', async () => {
  const l = await acquire(1, 'device', { browser: 'isolated' });
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  assert.match(await call(1, 'emulate', { lease: l, device: 'iphone-15' }), /emulating iphone-15/);
  assert.equal(await call(1, 'eval', { lease: l, js: 'screen.width' }), '393');          // device metrics applied
  assert.match(await call(1, 'eval', { lease: l, js: 'navigator.userAgent' }), /iPhone/);
  await call(1, 'emulate', { lease: l, reset: true });
  assert.notEqual(await call(1, 'eval', { lease: l, js: 'screen.width' }), '393');
  assert.match(await call(1, 'timezone', { lease: l, timezone: 'Asia/Tokyo' }), /Asia\/Tokyo/);
  await assert.rejects(call(1, 'timezone', { lease: l, timezone: 'Not/AZone' }), rejectsWith('bad_args'));
  await call(1, 'release', { lease: l });
});

test('net pack: cookies, in-page request carrying the session, and request routing', async () => {
  const l = await acquire(1, 'net', { browser: 'isolated' });
  await call(1, 'tab_open', { lease: l, url: `${site.url}/cookie` });
  await call(1, 'cookies', { lease: l, action: 'set', name: 'sid', value: 'abc123' });
  const got = await call(1, 'cookies', { lease: l, action: 'get', name: 'sid' });
  assert.match(got, /sid/); assert.match(got, /\(6 chars\)/); assert.doesNotMatch(got, /abc123/, 'values hidden by default');
  const req = await call(1, 'request', { lease: l, url: `${site.url}/api`, method: 'POST', body: 'x' });
  assert.match(req, /status: 200/); assert.match(req, /body-marker/);                  // the request carried the session and read the body
  await call(1, 'route', { lease: l, url: '/api', status: 503, body: 'down' });
  const blocked = await call(1, 'request', { lease: l, url: `${site.url}/api` });
  assert.match(blocked, /status: 503/); assert.match(blocked, /down/);
  await call(1, 'route', { lease: l, remove: true });
  await call(1, 'release', { lease: l });
});

test('scope pack: an allowlist confines the task; a per-task header is sent; values and limits hold', async () => {
  const host = new URL(site.url).hostname;
  const l = await acquire(1, 'scoped', { browser: 'isolated', allowedSites: ['example.com'], header: 'X-Audit: bounty-77' });
  await assert.rejects(call(1, 'tab_open', { lease: l, url: `${site.url}/form` }), rejectsWith('out_of_scope'));
  await call(1, 'release', { lease: l });
  const h = await acquire(2, 'hdr', { browser: 'isolated', allowedSites: [host], header: 'X-Audit: bounty-77' });
  await call(2, 'tab_open', { lease: h, url: `${site.url}/echo` });
  assert.match(await call(2, 'eval', { lease: h, js: 'document.body.innerText' }), /bounty-77/, 'the per-task header reached the server');
  await call(2, 'release', { lease: h });
  // Rate limiter smooths bursts: three navigations at 120/min take at least ~1s.
  const r = await acquire(3, 'rate', { browser: 'isolated', rateLimitPerMin: 120 });
  await call(3, 'tab_open', { lease: r, url: `${site.url}/form` });
  const t0 = Date.now();
  for (let i = 0; i < 3; i++) await call(3, 'navigate', { lease: r, url: `${site.url}/page?id=${i}` });
  assert.ok(Date.now() - t0 >= 800, 'rate limit added spacing');
  await call(3, 'release', { lease: r });
});

test('proxy chain: an isolated lease routes its traffic through a capture proxy; the real browser is never proxied', async () => {
  const proxy = await startProxy();
  try {
    // Isolated lease pointed at the recording proxy: its page load must pass through it.
    const l = await acquire(1, 'proxied', { browser: 'isolated', proxy: proxy.hostport });
    assert.equal(broker.leases.get(l).proxy, `http://${proxy.hostport}`, 'bare host:port becomes an http proxy');
    await call(1, 'tab_open', { lease: l, url: `${site.url}/page?id=prox` });
    assert.equal(await call(1, 'eval', { lease: l, js: 'document.title' }), 'page prox');
    assert.ok(proxy.hits.some((h) => h.includes('/page')), `the proxy should have seen the request; it saw: [${proxy.hits.join(', ')}]`);
    await call(1, 'release', { lease: l });
    // A second isolated lease with proxy "none" opts out even if a default were set, and does not go through it.
    const before = proxy.hits.length;
    const d = await acquire(2, 'direct', { browser: 'isolated', proxy: 'none' });
    assert.equal(broker.leases.get(d).proxy, null);
    await call(2, 'tab_open', { lease: d, url: `${site.url}/page?id=direct` });
    assert.equal(proxy.hits.length, before, 'a proxy:"none" lease must not route through the proxy');
    await call(2, 'release', { lease: d });
    // The user's real browser can never be rerouted through a capture proxy.
    await assert.rejects(acquire(3, 'noproxy', { proxy: proxy.hostport }), (e) => e.code === 'bad_args' && /isolated/.test(e.message));
  } finally { proxy.close(); }
});

test('stats aggregate per-tool output tokens, latency and error rate from the audit log', async () => {
  const { Audit } = await import('../src/audit.js');
  const out = Audit.stats(path.join(process.env.TABHARBOR_HOME, 'audit.log'));
  assert.match(out, /calls,.*tasks,.*output tokens total/);
  assert.match(out, /tool\s+calls\s+err%\s+med ms\s+med tok/);
  assert.match(out, /\bsnapshot\b/); assert.match(out, /\beval\b/);
});

test('abandoned leases are reclaimed: idle timeout, dead owner process, vanished client', async () => {
  const idle = await acquire(1, 'idle', { ttlMinutes: 0.02 });                       // 1.2 s
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
  const owned = await acquire(null, 'owned', { ownerPid: child.pid });
  const client = await acquire(77, 'client');
  for (const [c, l] of [[1, idle], [null, owned], [77, client]]) await call(c, 'tab_open', { lease: l, url: `${site.url}/page?id=x` });
  assert.equal(await ours(), 3);
  child.kill();
  broker.clientGone(77);
  await until(() => broker.leases.size === 0, 15000, 'all three leases reclaimed');
  await until(async () => (await ours()) === 0, 5000, 'their tabs closed');
  await assert.rejects(call(1, 'tab_list', { lease: idle }), rejectsWith('no_lease'));
});

test('a busy lease is not expired mid-command, and the tab limit holds', async () => {
  const l = await acquire(1, 'busy', { ttlMinutes: 0.02 });
  await call(1, 'tab_open', { lease: l, url: `${site.url}/page?id=busy` });
  await call(1, 'wait', { lease: l, ms: 7000 });                                       // far longer than the ttl
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.title' }), 'page busy');
  await call(1, 'release', { lease: l });
  const small = new Broker(cfg({ maxTabsPerLease: 2 }));
  const s = (await dispatch(small, 1, 'acquire', { task: 'limit' })).lease;
  await dispatch(small, 1, 'tab_open', { lease: s }); await dispatch(small, 1, 'tab_open', { lease: s });
  await assert.rejects(dispatch(small, 1, 'tab_open', { lease: s }), rejectsWith('tab_limit'));
  await small.shutdown();
});

test('isolated leases get clean, mutually separate sessions and leave nothing behind', async () => {
  const isoDirs = () => fs.readdirSync(path.dirname(TMP)).filter((n) => n.startsWith('tabharbor-iso-'));
  const earlier = new Set(isoDirs());                                                   // other runs' dirs are not this test's
  const a = await acquire(1, 'iso-a', { browser: 'isolated' }), b = await acquire(2, 'iso-b', { browser: 'isolated' });
  await call(1, 'tab_open', { lease: a, url: `${site.url}/cookie` });
  await call(1, 'eval', { lease: a, js: 'document.cookie = "who=a; path=/"' });
  await call(1, 'reload', { lease: a });
  assert.equal(await call(1, 'eval', { lease: a, js: 'document.title' }), 'who=a');
  await call(2, 'tab_open', { lease: b, url: `${site.url}/cookie` });
  assert.equal(await call(2, 'eval', { lease: b, js: 'document.title' }), 'none', 'second isolated lease must not see the first one\'s cookies');
  assert.ok(broker.status().browsers.some((x) => x.name === 'isolated'));
  const dir = isoDirs().filter((n) => !earlier.has(n));
  assert.equal(dir.length, 1, 'one temp profile serves every isolated lease');
  assert.equal((await human.pages()).some((p) => p.url.endsWith('/cookie')), false, 'isolated tabs do not appear in the shared browser');
  await call(1, 'release', { lease: a });
  assert.equal(await call(2, 'eval', { lease: b, js: 'document.title' }), 'none', 'releasing one isolated lease leaves the other running');
  await call(2, 'release', { lease: b });
  assert.equal(broker.status().browsers.some((x) => x.name === 'isolated'), false);
  await until(() => !fs.readdirSync(path.dirname(TMP)).some((n) => dir.includes(n)), 8000, 'isolated profile dir removed');
});

test('concurrent first use launches a profile exactly once; a browser restart is survived', async () => {
  const leases = await Promise.all(Array.from({ length: 6 }, (_, i) => acquire(200 + i, `launch-${i}`, { browser: 'second' })));
  const o = await outsider(wsOf('second'));
  await Promise.all(leases.map((l, i) => call(200 + i, 'tab_open', { lease: l, url: `${site.url}/page?id=${i}` })));
  assert.equal((await o.pages()).filter((p) => p.url.includes('/page?id=')).length, 6, 'all six tasks share the one browser that was launched');
  // The browser goes away underneath them.
  o.send('Browser.close').catch(() => {});
  await until(() => !broker.status().browsers.find((b) => b.name === 'second').connected, 10000, 'disconnect noticed');
  await assert.rejects(call(200, 'eval', { lease: leases[0], js: '1' }), rejectsWith('no_tab'));
  assert.equal(broker.leases.size, 6, 'leases survive a browser restart; only their tabs are gone');
  await until(() => !isLocked(profileDir('second')), 10000, 'old chrome fully exited');
  assert.match(await call(200, 'tab_open', { lease: leases[0], url: `${site.url}/page?id=back` }), /page back/);   // relaunches on demand
  await Promise.all(leases.map((l, i) => call(200 + i, 'release', { lease: l })));
});

test('a profile already open without debugging is refused, not launched a second time', async () => {
  const dir = profileDir('busy');
  fs.mkdirSync(dir, { recursive: true });
  const chrome = spawn(findChrome(), [`--user-data-dir=${dir}`, '--no-first-run', ...CHROME_ARGS, 'about:blank'], { stdio: 'ignore' });
  await until(() => isLocked(dir), 15000, 'plain chrome to start');
  const b = new Broker(cfg({ browsers: { main: { userDataDir: dir, args: CHROME_ARGS } } }));
  await assert.rejects(dispatch(b, 1, 'acquire', { task: 'x' }), rejectsWith('profile_in_use'));
  assert.equal(b.leases.size, 0);
  await b.shutdown(); chrome.kill();
  await until(() => !isLocked(dir), 10000, 'plain chrome to exit');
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

test('lease limits: idle time is capped, a lease has a maximum length, and a late call learns why its lease ended', async () => {
  const r = await dispatch(broker, 1, 'acquire', { task: 'greedy', ttlMinutes: 100000 });
  assert.match(r.text, /reclaimed after 60 min \(the most this machine allows; you asked for 100000\)/);
  assert.ok(broker.status().leases.find((x) => x.task === 'greedy').expiresInSeconds <= 3600);
  await call(1, 'release', { lease: r.lease });
  await assert.rejects(call(1, 'tab_list', { lease: r.lease }), (e) => e.code === 'no_lease' && /task "greedy" ended at .*released/.test(e.message));
  const rows = fs.readFileSync(path.join(process.env.TABHARBOR_HOME, 'audit.log'), 'utf8').trim().split('\n').map((x) => JSON.parse(x));
  assert.equal(rows.at(-1).task, 'greedy', 'the refused call is still attributed to its task');
  assert.match(rows.at(-1).msg, /ended at/, 'and the audit log keeps the error message');
  const short = new Broker(cfg({ maxLeaseHours: 1 / 3600 }));                        // one second
  const s = (await dispatch(short, 1, 'acquire', { task: 'long-runner' })).lease;
  for (let i = 0; i < 4; i++) { await sleep(500); await dispatch(short, 1, 'tab_list', { lease: s }).catch(() => {}); }   // kept busy, never idle
  await until(() => short.leases.size === 0, 10000, 'lease ended at its maximum length');
  await assert.rejects(dispatch(short, 1, 'tab_list', { lease: s }), (e) => /maximum lease length/.test(e.message));
  await short.shutdown();
});

test('stats count an image at what a model pays for it, not its base64 length', async () => {
  const { imageTokens } = await import('../src/audit.js');
  const l = await acquire(1, 'img-cost');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  const shot = await dispatch(broker, 1, 'screenshot', { lease: l });
  assert.ok(shot.image.length / 4 > 2 * 1600, 'as base64 text, even a simple page is several times the true cost');
  const row = fs.readFileSync(path.join(process.env.TABHARBOR_HOME, 'audit.log'), 'utf8').trim().split('\n').map((x) => JSON.parse(x)).findLast((x) => x.tool === 'screenshot');
  assert.ok(row.imgTokens > 100 && row.imgTokens <= 1600 && row.outTokens < 1700, `image counted as ${row.imgTokens} tokens`);
  // 1000x1000 is ~1333 tokens; 1263x8000 (a tall full page) is shrunk to fit, so ~1500, not millions.
  const png = (w, h) => { const b = Buffer.alloc(24); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b.toString('base64'); };
  assert.equal(imageTokens(png(1000, 1000)), 1334); assert.ok(imageTokens(png(1263, 8000)) < 1600);
  await call(1, 'release', { lease: l });
});

test('download: from a link, from a url with the session, by catching a scripted download, and from a blob', async () => {
  const dir = path.join(TMP, 'downloads');
  const l = await acquire(1, 'dl', { browser: 'isolated' });
  await call(1, 'tab_open', { lease: l, url: `${site.url}/dl` });
  await call(1, 'cookies', { lease: l, action: 'set', name: 'sid', value: 'abc123' });
  // A link target into a folder: the server's file name is kept, and the tab's cookie went with the request.
  const a = await call(1, 'download', { lease: l, target: '#link', path: dir + path.sep });
  assert.match(a, /saved .*report\.txt/);
  assert.match(fs.readFileSync(path.join(dir, 'report.txt'), 'utf8'), /cookie=sid=abc123/);
  // Same folder again: nothing is overwritten.
  assert.match(await call(1, 'download', { lease: l, url: '/file', path: dir }), /report \(2\)\.txt/);
  // A redirect to another host does not carry this host's cookies.
  const hop = path.join(dir, 'hop.txt');
  await call(1, 'download', { lease: l, url: `/hop?to=${encodeURIComponent(site.altUrl + '/file')}`, path: hop });
  assert.equal(fs.readFileSync(hop, 'utf8'), 'file body; cookie=');
  // A button whose script creates and clicks a link: the download it starts is caught.
  const s = await call(1, 'download', { lease: l, target: '#scripted', path: path.join(dir, 'scripted.txt') });
  assert.match(s, /saved .*scripted\.txt/); assert.match(fs.readFileSync(path.join(dir, 'scripted.txt'), 'utf8'), /file body/);
  // A blob link only exists inside the page.
  await call(1, 'click', { lease: l, target: '#blob' });
  await call(1, 'download', { lease: l, target: '#bloblink', path: path.join(dir, 'blob.txt') });
  assert.equal(fs.readFileSync(path.join(dir, 'blob.txt'), 'utf8'), 'made in page');
  await assert.rejects(call(1, 'download', { lease: l, url: '/file', path: 'relative.txt' }), rejectsWith('bad_args'));
  await assert.rejects(call(1, 'download', { lease: l, target: 'h1, title', path: dir }), (e) => ['no_download', 'not_found', 'not_visible'].includes(e.code));
  await call(1, 'release', { lease: l });
  // Scope applies to every hop, not only the first URL.
  const host = new URL(site.url).hostname;
  const sc = await acquire(2, 'dl-scoped', { browser: 'isolated', allowedSites: [host] });
  await call(2, 'tab_open', { lease: sc, url: `${site.url}/dl` });
  await assert.rejects(call(2, 'download', { lease: sc, url: `/hop?to=${encodeURIComponent(site.altUrl + '/file')}`, path: hop }), rejectsWith('out_of_scope'));
  await call(2, 'release', { lease: sc });
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
test('record: a video of the tab is saved; a bad path keeps the recording running', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const l = await acquire(1, 'rec', { browser: 'isolated' });
  await call(1, 'tab_open', { lease: l, url: `${site.url}/page?id=rec` });
  assert.match(await call(1, 'record', { lease: l, action: 'start' }), /recording this tab/);
  await assert.rejects(call(1, 'record', { lease: l, action: 'start' }), rejectsWith('bad_args'));
  for (const v of ['one', 'two', 'three']) { await call(1, 'fill', { lease: l, target: '#in', value: v }); await call(1, 'click', { lease: l, target: '#add' }); await sleep(200); }
  assert.match(await call(1, 'screenshot', { lease: l, path: path.join(TMP, 'mid.png') }), /saved/, 'screenshots still work while recording');
  await assert.rejects(call(1, 'record', { lease: l, action: 'stop', path: path.join(TMP, 'demo.avi') }), rejectsWith('bad_args'));
  const out = path.join(TMP, 'demo.mp4');
  assert.match(await call(1, 'record', { lease: l, action: 'stop', path: out }), /saved .*demo\.mp4 \(\d+\.\ds, \d+ frames/);
  assert.ok(fs.statSync(out).size > 1000);
  await assert.rejects(call(1, 'record', { lease: l, action: 'stop', path: out }), rejectsWith('bad_args'));
  await call(1, 'release', { lease: l });
});

test('an idle shared browser can be let go and is reconnected on the next acquire', async () => {
  const b = new Broker(cfg({ disconnectIdleMinutes: 1 / 60 }));                       // one second
  const l = (await dispatch(b, 1, 'acquire', { task: 'brief' })).lease;
  await dispatch(b, 1, 'release', { lease: l });
  await until(() => !b.status().browsers.find((x) => x.name === 'main').connected, 15000, 'idle disconnect');
  const again = (await dispatch(b, 1, 'acquire', { task: 'again' })).lease;
  assert.match((await dispatch(b, 1, 'tab_open', { lease: again, url: `${site.url}/page?id=back` })).text, /page back/);
  await dispatch(b, 1, 'release', { lease: again });
  await b.shutdown();
});

function isLocked(dir) {
  if (process.platform !== 'win32') { try { fs.readlinkSync(path.join(dir, 'SingletonLock')); return true; } catch { return false; } }
  const lock = path.join(dir, 'lockfile');
  if (!fs.existsSync(lock)) return false;
  try { fs.closeSync(fs.openSync(lock, 'r+')); return false; } catch { return true; }
}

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

test('the per-task header reaches a cross-origin API without breaking CORS, stays in scope, and coexists with route rules', async () => {
  const api = `${site.url}/cors`, apiHost = new URL(site.url).hostname, pageHost = new URL(site.altUrl).hostname;
  const tagged = async (lease) => JSON.parse(await call(1, 'eval', { lease, js: `fetch(${JSON.stringify(api)}, { method: 'POST', body: '{}' }).then((r) => r.text(), (e) => JSON.stringify({ failed: e.message }))` }));
  // Scope covers the page and its API: the API call succeeds (no preflight) and carries the header.
  const l = await acquire(1, 'spa', { browser: 'isolated', allowedSites: [pageHost, apiHost], header: 'X-Audit: bounty-77' });
  await call(1, 'tab_open', { lease: l, url: `${site.altUrl}/page?id=spa` });
  const got = await tagged(l);
  assert.equal(got.failed, undefined, `the cross-origin call must not fail: ${JSON.stringify(got)}`);
  assert.equal(got['x-audit'], 'bounty-77');
  // A route rule on the same tab works alongside the header, and the header still goes out.
  await call(1, 'route', { lease: l, url: '/api', status: 503, body: 'down' });
  assert.match(await call(1, 'request', { lease: l, url: `${site.altUrl}/api` }), /status: 503/);
  assert.equal((await tagged(l))['x-audit'], 'bounty-77');
  assert.match(await call(1, 'route', { lease: l, remove: true }), /removed 1/);
  assert.equal((await tagged(l))['x-audit'], 'bounty-77', 'removing routes leaves the header in place');
  await call(1, 'release', { lease: l });
  // The API host is outside this lease's scope, so the identifying header is not sent there.
  const s = await acquire(1, 'scoped-out', { browser: 'isolated', allowedSites: [pageHost], header: 'X-Audit: bounty-77' });
  await call(1, 'tab_open', { lease: s, url: `${site.altUrl}/page?id=spa` });
  assert.equal((await tagged(s))['x-audit'], undefined);
  await call(1, 'release', { lease: s });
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

test('route rules set before the first tab cover its first page load, and every later tab', async () => {
  const l = await acquire(1, 'route-early', { browser: 'isolated' });
  assert.match(await call(1, 'route', { lease: l, pattern: '/api', block: true }), /every tab it opens/);   // "pattern" is taken as url
  await call(1, 'tab_open', { lease: l, url: `${site.url}/dev` });
  await sleep(500);
  assert.match(await call(1, 'network', { lease: l, filter: '/api' }), /FAIL/, 'the first load\'s request was blocked');
  assert.doesNotMatch(await call(1, 'eval', { lease: l, js: 'document.title' }), /api true/);
  await call(1, 'tab_open', { lease: l, url: `${site.url}/dev` });
  await sleep(500);
  assert.match(await call(1, 'network', { lease: l, filter: '/api' }), /FAIL/, 'a second tab is covered too');
  await call(1, 'route', { lease: l, remove: true });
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

test('a page that never finishes loading is usable at once; a file that is not shown is explained, not reported as loaded', async () => {
  const l = await acquire(1, 'loads');
  const t0 = Date.now();
  const opened = await call(1, 'tab_open', { lease: l, url: `${site.url}/slowload` });
  assert.ok(Date.now() - t0 < 6000, `tab_open took ${Date.now() - t0} ms`);
  assert.match(opened, /slow/);
  // A URL that names a file is fetched outside the browser, where no download manager sees it. A PDF is then shown in
  // the tab from that copy, so the user sees it and the agent is told where to read it.
  const pdf = await call(1, 'navigate', { lease: l, url: `${site.url}/doc.pdf` });
  assert.match(pdf, /is a file, not a page\. Tabharbor fetched it directly .+ and saved (.+doc\.pdf) \(1 kB, application\/pdf\)/);
  const saved = pdf.match(/and saved (.+doc\.pdf) \(/)[1];
  assert.equal(fs.readFileSync(saved, 'utf8'), '%PDF-1.4 statement');
  assert.match(pdf, /shown in the tab from that copy, in Chrome's own PDF viewer\. .+read .+doc\.pdf itself.+back returns to .*slowload/);
  assert.match(await call(1, 'eval', { lease: l, js: 'location.href' }), /^file:\/\/\/.+doc\.pdf$/);
  assert.match(await call(1, 'back', { lease: l }), /slowload/);
  assert.match(await call(1, 'navigate', { lease: l, url: `${site.url}/missing.pdf` }), /missing\.pdf$/m, 'an error answer is shown as a page');
  // A file the URL does not reveal is taken by the tab's interceptor before the browser gets it, named by its type, and shown.
  const pdf2 = await call(1, 'navigate', { lease: l, url: `${site.url}/getdoc` });
  assert.match(pdf2, /is a file \(application\/pdf, 1 kB\), not a page\. Tabharbor saved it to (.+getdoc\.pdf)\. It is shown in the tab/);
  assert.equal(fs.readFileSync(pdf2.match(/saved it to (.+getdoc\.pdf)\./)[1], 'utf8'), '%PDF-1.4 no extension');
  // A local PDF is opened in Chrome's viewer as it is: no copy is made.
  const before = fs.readdirSync(path.dirname(saved)).length;
  assert.match(await call(1, 'navigate', { lease: l, url: pathToFileURL(saved).href }), /doc\.pdf$/m);
  assert.equal(fs.readdirSync(path.dirname(saved)).length, before, 'nothing new was saved');
  assert.match(await call(1, 'eval', { lease: l, js: 'location.href' }), /^file:\/\/\/.+doc\.pdf$/);
  // A link to a file is fetched rather than clicked; a PDF is shown.
  await call(1, 'navigate', { lease: l, url: `${site.url}/dl` });
  await call(1, 'eval', { lease: l, js: `document.body.insertAdjacentHTML('beforeend', '<a id="pdflink" href="/doc.pdf">PDF</a>')` });
  assert.match(await call(1, 'click', { lease: l, target: '#pdflink' }), /^clicked #pdflink: it links to a file\. .+fetched it directly.+shown in the tab/);
  await call(1, 'back', { lease: l });
  // A plain click on an attachment link: saved the same way, and the task is told with its next call.
  const t1 = Date.now();
  const clicked = await call(1, 'click', { lease: l, target: '#link' });
  assert.ok(Date.now() - t1 < 4000, `click took ${Date.now() - t1} ms`);
  assert.match(clicked, /\/file was a file, not a page: Tabharbor saved it to .+report\.txt/);
  // Something outside the page (an outsider's interception, standing in for an extension) stops a page's response.
  const o = await outsider(wsOf('main'));
  const target = (await o.pages()).find((p) => p.url.includes('/dl'));
  const { sessionId } = await o.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  await o.send('Fetch.enable', { patterns: [{ urlPattern: '*id=stopped*', requestStage: 'Response' }] }, sessionId);
  o.onEvent = (m) => { if (m.method === 'Fetch.requestPaused') o.send('Fetch.failRequest', { requestId: m.params.requestId, errorReason: 'Aborted' }, sessionId); };
  await assert.rejects(call(1, 'navigate', { lease: l, url: `${site.url}/page?id=stopped` }), (e) => e.code === 'not_shown' && /still on .*\/dl/.test(e.message) && /something outside the page took it/.test(e.message));
  o.close();
  await call(1, 'release', { lease: l });
});

test('download: a blob the page revokes at once is still saved', async () => {
  const dir = path.join(TMP, 'downloads2');
  const l = await acquire(1, 'dl2', { browser: 'isolated' });
  await call(1, 'tab_open', { lease: l, url: `${site.url}/dl` });
  assert.match(await call(1, 'download', { lease: l, target: '#revoked', path: path.join(dir, 'r.txt') }), /saved/);
  assert.equal(fs.readFileSync(path.join(dir, 'r.txt'), 'utf8'), 'gone at once');
  await call(1, 'release', { lease: l });
});

test('handoff: the user gets the tab with a note, the task waits and may only look, and the user or the page ends it', async () => {
  const l = await acquire(1, 'needs-human');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  await assert.rejects(call(1, 'handoff', { lease: l }), rejectsWith('bad_args'), 'ask is needed to start');
  assert.match(await call(1, 'handoff', { lease: l, ask: 'Please tick Agree.', minutes: 0.05 }), /^Still waiting for the user \(0 min so far\) to: Please tick Agree\./);
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.title' }), '\u23F3 Needs you: form');
  assert.equal(await call(1, 'eval', { lease: l, js: '!!document.querySelector("[data-tabharbor-handoff]")' }), 'true');
  // The task may look but not act; the page's own scripts cannot reach the binding that reports the user's answer.
  await assert.rejects(call(1, 'click', { lease: l, target: '#agree' }), rejectsWith('with_user'));
  assert.equal(await call(1, 'eval', { lease: l, js: 'typeof __tabharborHandoff' }), 'undefined');
  // A page cannot press Done for the user: a synthetic click does not count.
  await call(1, 'eval', { lease: l, js: 'document.querySelector("[data-tabharbor-handoff]").click(); 1' });
  // The user presses Done (a real click, through a separate client, as a person would).
  const o = await outsider(wsOf('main'));
  const target = (await o.pages()).find((p) => p.url.includes('/form'));
  const { sessionId } = await o.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const waiting = call(1, 'handoff', { lease: l, minutes: 0.5 });
  const page = (expression) => o.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId).then((r) => r.result.value);
  assert.equal(await page('document.querySelector("[data-tabharbor-handoff]").shadowRoot'), null, 'the note is a closed shadow root');
  const box = await page('document.querySelector("[data-tabharbor-handoff]").getBoundingClientRect().toJSON()');
  for (const type of ['mousePressed', 'mouseReleased']) await o.send('Input.dispatchMouseEvent', { type, x: box.left + 40, y: box.bottom - 27, button: 'left', clickCount: 1 }, sessionId);
  assert.match(await waiting, /^The user pressed Done\. The tab is yours again, now on: form/);
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.title + "|" + !!document.querySelector("[data-tabharbor-handoff]")' }), 'form|false');
  assert.match(await call(1, 'click', { lease: l, target: '#agree' }), /clicked/);
  // A condition ends it too, and the note follows the user to every page the tab loads meanwhile.
  await call(1, 'handoff', { lease: l, ask: 'Go to the next page.', minutes: 0.05 });
  await o.send('Page.navigate', { url: `${site.url}/page?id=next` }, sessionId);
  await until(async () => (await call(1, 'eval', { lease: l, js: 'document.title' })) === '\u23F3 Needs you: page next', 5000, 'note on the next page');
  assert.match(await call(1, 'handoff', { lease: l, url: 'id=next', minutes: 0.05 }), /^Done: url "id=next" was reached\./);
  // cancel takes it back.
  await call(1, 'handoff', { lease: l, ask: 'Anything.', minutes: 0.05 });
  assert.match(await call(1, 'handoff', { lease: l, cancel: true }), /cancelled/);
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.title' }), 'page next');
  // A task that ends while the user still has the tab leaves it open for them, without the note.
  await call(1, 'handoff', { lease: l, ask: 'Keep this.', minutes: 0.05 });
  assert.match(await call(1, 'release', { lease: l }), /left open for the user: t1/);
  assert.equal(await page('document.title'), 'page next');
  await o.send('Target.closeTarget', { targetId: target.targetId });
  o.close();
  // The isolated browser is headless: nobody could see the note.
  const iso = await acquire(2, 'iso-handoff', { browser: 'isolated' });
  await call(2, 'tab_open', { lease: iso, url: `${site.url}/form` });
  if (!process.env.TH_HEADED) await assert.rejects(call(2, 'handoff', { lease: iso, ask: 'x', minutes: 0.05 }), rejectsWith('bad_args'));
  await call(2, 'release', { lease: iso });
});

test('overlay: needs text, clearing nothing is not an error, and a headless tab is refused', async () => {
  const l = await acquire(1, 'overlay', { browser: 'isolated' });
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  await assert.rejects(call(1, 'overlay', { lease: l }), rejectsWith('bad_args'));
  assert.match(await call(1, 'overlay', { lease: l, clear: true }), /nothing to remove/);
  // The isolated browser is headless: nobody could see the note. (Shown for real only with TH_HEADED, by hand.)
  if (!process.env.TH_HEADED) await assert.rejects(call(1, 'overlay', { lease: l, text: 'a hint' }), rejectsWith('bad_args'));
  await call(1, 'release', { lease: l });
});

test('overlay rules: each needs match and text', async () => {
  const l = await acquire(1, 'overlay-rules', { browser: 'isolated' });
  await call(1, 'tab_open', { lease: l, url: `${site.url}/quiz` });
  await assert.rejects(call(1, 'overlay', { lease: l, rules: [{ match: 'First' }] }), rejectsWith('bad_args'));
  await assert.rejects(call(1, 'overlay', { lease: l, rules: ['not an object'] }), rejectsWith('bad_args'));
  await call(1, 'release', { lease: l });
});

test('watch: questions as they appear, the field the user is in, timer alerts, a form sent, and the tab closing', async () => {
  const l = await acquire(1, 'watch');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/quiz` });
  const seen = [];
  // Events arrive over several calls; nothing is lost between them.
  const follow = async (re, label, extra = {}) => until(async () => { seen.push(await call(1, 'watch', { lease: l, timeoutMs: 1500, ...extra })); return re.test(seen.join('\n')); }, 10000, label);
  await follow(/question: "1\. First question"/, 'first question', { timer: '#timer', alertAt: [2] });
  await call(1, 'eval', { lease: l, js: 'const a = document.getElementById("a1"); a.focus(); a.value = "one two three"; 1' });
  await follow(/focus: "1\. First question" \(3 words so far\)/, 'focus with word count');
  await follow(/question: "2\. Second question"/, 'a question revealed later');
  await follow(/timer: 00:02 left/, 'timer alert');
  await follow(/timer: time is up/, 'time up');
  await call(1, 'click', { lease: l, target: '#send' });
  await follow(/sent: POST \/api → 200/, 'form sent');
  assert.match(seen.at(-1), /now: in "1\. First question"|now: 00:00 left/);
  // A watch that is waiting when the tab closes returns at once, with what the page last sent.
  const waiting = call(1, 'watch', { lease: l, timeoutMs: 30000 });
  await sleep(300);
  await call(1, 'tab_close', { lease: l });
  assert.match(await waiting, /gone: closed by its task; last page .*\/quiz; last form or request sent: POST \/api → 200/);
});

test('restarts wait for state they would drop; a waiting watch is answered "retry"', async () => {
  const l = await acquire(1, 'quiet');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/page?id=still` });   // a page where nothing changes by itself
  assert.equal(broker.quiet(), null, 'a plain lease with a tab moves to a new daemon as it is');
  await call(1, 'emulate', { lease: l, device: 'phone' });
  assert.match(broker.quiet(), /task "quiet" has set emulate on t1/);
  await call(1, 'emulate', { lease: l, reset: true });
  assert.equal(broker.quiet(), null, 'reset gives the state back');
  assert.match(await call(1, 'watch', { lease: l, timeoutMs: 1000 }), /question:/);   // the page's questions, at once
  const waiting = call(1, 'watch', { lease: l, timeoutMs: 30000 });                     // now nothing happens: it waits
  await sleep(300);
  broker.interrupt();
  await assert.rejects(waiting, rejectsWith('retry'));
  const iso = await acquire(2, 'iso', { browser: 'isolated' });
  assert.match(broker.quiet(), /isolated browser/);
  await call(2, 'release', { lease: iso });
});

test('a task confined to a scope may still blank its tab or open a local file', async () => {
  const l = await acquire(1, 'scoped-blank', { allowedSites: ['127.0.0.1'] });
  await call(1, 'tab_open', { lease: l, url: `${site.url}/page?id=s` });
  assert.match(await call(1, 'navigate', { lease: l, url: 'about:blank' }), /about:blank/);
  assert.match(await call(1, 'eval', { lease: l, js: '1 + 1' }), /2/);
  await assert.rejects(call(1, 'navigate', { lease: l, url: 'https://example.com/' }), rejectsWith('out_of_scope'));
  await call(1, 'release', { lease: l });
});

test('audit log: secrets an earlier version logged are masked when the daemon starts; ordinary text is kept', async () => {
  const { Audit } = await import('../src/audit.js');
  const file = path.join(TMP, 'old-audit.log');
  const rows = [
    { at: 'x', task: 't', tool: 'fill', args: { target: 'input[type=password]', value: 'old-secret-pw' }, ok: false, error: 'no_tab' },
    { at: 'x', task: 't', tool: 'fill', args: { target: '#name', value: 'Ada Lovelace' }, ok: true },
    { at: 'x', task: 't', tool: 'eval', args: { js: "fetch('/a', { headers: { Authorization: 'Bearer abcdefghijkl123' } })" }, ok: true },
    { at: 'x', task: 't', tool: 'fill', args: { target: '#pw', value: '(password field, 9 chars)' }, ok: true },
  ];
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  assert.equal(Audit.scrubFile(file), 2);
  const text = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /old-secret-pw|abcdefghijkl123/);
  assert.match(text, /"value":"\(secret field, 13 chars\)"/);
  assert.match(text, /"value":"Ada Lovelace"/);
  assert.match(text, /"value":"\(password field, 9 chars\)"/, 'a value masked by an earlier version is left as it was');
  assert.equal(Audit.scrubFile(file), 0, 'a second pass changes nothing');
});

test('on a page that never finishes loading and changes by itself (Gmail), an ignored click says so at once; a real one does not', async () => {
  const l = await acquire(1, 'noisy');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/noisy` });
  const t0 = Date.now();
  assert.match(await call(1, 'click', { lease: l, target: '#dead' }), /No effect within 1 s.+beyond what it keeps doing by itself/);
  assert.ok(Date.now() - t0 < 4000, `the click took ${Date.now() - t0} ms; it must not wait for a load that never ends`);
  assert.doesNotMatch(await call(1, 'click', { lease: l, target: '#live' }), /No effect/);
  assert.match(await call(1, 'eval', { lease: l, js: 'location.hash' }), /thread/);
  await call(1, 'release', { lease: l });
});

test('tabs_all: tabs by window, what the user opened, navigated and closed since the last look; release says where a taken tab was left', async () => {
  const l = await acquire(1, 'aware');
  await call(1, 'tabs_all', { lease: l, changes: true });   // sets the starting point
  const id = await human.open(`${site.url}/page?id=fresh`);
  const { sessionId } = await human.send('Target.attachToTarget', { targetId: id, flatten: true });
  await human.send('Page.navigate', { url: `${site.url}/page?id=moved` }, sessionId);
  await until(async () => (await human.pages()).some((p) => p.url.includes('id=moved')));
  await sleep(300);
  const all = await call(1, 'tabs_all', { lease: l, changes: true });
  assert.match(all, /^Window \S+/m);
  assert.match(all, /Marks: \* the user is in it now/);
  assert.match(all, new RegExp(`opened\\s+${id.slice(0, 6).toLowerCase()}`, 'i'));
  assert.match(all, /navigated .*id=fresh -> .*id=moved/);
  assert.match(all, /page moved .*\(navigated .* from .*id=fresh\)/);
  assert.match(await call(1, 'tabs_all', { lease: l, changes: true }), /Changes since your previous tabs_all:\n  none/);
  // Taking the tab, moving it on and releasing: the user is told their tab is not where they left it.
  await human.send('Target.detachFromTarget', { sessionId });
  await call(1, 'tab_take', { lease: l, match: 'id=moved' });
  await call(1, 'navigate', { lease: l, url: `${site.url}/page?id=elsewhere` });
  assert.match(await call(1, 'release', { lease: l }), /t1 was on .*id=moved when you took it and is left on .*id=elsewhere/);
  const l2 = await acquire(1, 'aware-2');
  await human.send('Target.closeTarget', { targetId: id });
  await sleep(300);
  assert.match(await call(1, 'tabs_all', { lease: l2, changes: true }), new RegExp(`closed\\s+${id.slice(0, 6).toLowerCase()}\\s+page elsewhere`, 'i'));
  await call(1, 'release', { lease: l2 });
});

test('tab tags: a named tab is found again after navigation and across leases; when it closes the tag says so and never moves', async () => {
  const id = await human.open(`${site.url}/page?id=contract`);
  const a = await acquire(1, 'tagger');
  assert.match(await call(1, 'tab_tag', { lease: a, tag: 'gn-contract', tab: 'id=contract' }), /tagged \w{6} "gn-contract".*id=contract/);
  await assert.rejects(call(1, 'tab_tag', { lease: a, tag: 't3', tab: 'id=contract' }), rejectsWith('bad_args'));
  assert.match(await call(1, 'tabs_all', { lease: a }), /id=contract\s+\[tag: gn-contract\]/);
  await call(1, 'release', { lease: a });
  const b = await acquire(2, 'later-task');
  assert.match(await call(2, 'tab_take', { lease: b, match: 'gn-contract' }), /took over t1: page contract/);
  await call(2, 'navigate', { lease: b, tab: 'gn-contract', url: `${site.url}/page?id=uc` });
  assert.match(await call(2, 'eval', { lease: b, tab: 'GN-Contract', js: 'location.search' }), /id=uc/);
  await call(2, 'release', { lease: b });
  await human.send('Target.closeTarget', { targetId: id });
  await sleep(300);
  const c = await acquire(1, 'after-close');
  await call(1, 'tab_open', { lease: c, url: `${site.url}/page?id=uc` });   // same URL: the tag must still not land here
  await assert.rejects(call(1, 'tab_take', { lease: c, match: 'gn-contract' }), (e) => e.code === 'tab_gone' && /closed \d+s ago\. Its last page was .*id=uc/.test(e.message));
  assert.match(await call(1, 'tabs_all', { lease: c }), /Closed tagged tabs:\n  gn-contract  CLOSED/);
  assert.match(await call(1, 'tab_tag', { lease: c, tag: 'gn-contract' }), /tagged .*"gn-contract" \(it was on a tab closed: .*id=uc\)/);
  assert.match(await call(1, 'tab_tag', { lease: c, tag: 'gn-contract', remove: true }), /removed/);
  await call(1, 'release', { lease: c });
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

test('a url condition is matched before the "?": a sign-in page that carries the address to return to has not reached it', async () => {
  const { urlMatches } = await import('../src/tab.js');
  assert.equal(urlMatches('https://accounts.google.com/step?continue=https%3A%2F%2Fmail.google.com%2Fmail%2Fu%2F2%2F', 'mail.google.com/mail/u/2'), false);
  assert.equal(urlMatches('https://accounts.google.com/v3/signin?continue=https://mail.google.com/mail/u/2/?view=cm', 'mail.google.com/mail/u/2'), false);
  assert.equal(urlMatches('https://mail.google.com/mail/u/2/?view=cm', 'mail.google.com/mail/u/2'), true);
  assert.equal(urlMatches('https://x.test/list?tab=done', 'tab=done'), true, 'a part with = is meant for the query string');
  const l = await acquire(1, 'url-query');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/page?id=1&continue=https://mail.example.com/inbox` });
  await assert.rejects(call(1, 'wait', { lease: l, url: 'mail.example.com/inbox', timeoutMs: 600 }), (e) => e.code === 'timeout' && /only after the "\?"/.test(e.message));
  assert.match(await call(1, 'wait', { lease: l, url: '/page' }), /url contains/);
  await call(1, 'release', { lease: l });
});

test('a click that only sends a request names it, on a page that polls by itself; text is found across neighbouring elements', async () => {
  const l = await acquire(1, 'busy-save');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/busysave` });
  await sleep(800);   // the page has been polling for a while, as a real one has
  for (let i = 0; i < 2; i++) assert.match(await call(1, 'click', { lease: l, target: '#save' }), /^clicked #save\nThe page did not change; the click made it send: POST \/api 200$/);
  await call(1, 'navigate', { lease: l, url: `${site.url}/cells` });
  assert.match(await call(1, 'click', { lease: l, target: 'text=Ada Lovelace 10:32' }), /^clicked/);
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.title' }), 'opened');
  assert.match(await call(1, 'hover', { lease: l, target: '[role=gridcell]:has-text("Ada Lovelace 10:32 See you then")' }), /hovering/);
  await call(1, 'release', { lease: l });
});

test('frames of the same site: a selector that only matches inside one says how to reach it, and a chain reads, clicks and uploads there', async () => {
  const file = path.join(TMP, 'avatar.jpg'); fs.writeFileSync(file, 'jpg');
  const l = await acquire(1, 'frames');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/frames` });
  await until(() => call(1, 'eval', { lease: l, js: 'document.querySelectorAll("iframe")[1].contentDocument?.readyState === "complete"' }).then((v) => v === 'true'));
  await assert.rejects(call(1, 'click', { lease: l, target: '#pick' }), (e) => e.code === 'not_found' && e.message.includes('It is inside a frame: use "iframe[title=\\"picture\\"] >> #pick"'));
  await assert.rejects(call(1, 'wait', { lease: l, selector: '#pick', timeoutMs: 400 }), (e) => /it IS inside a frame.*iframe\[title=\\"picture\\"\] >> #pick/.test(e.message));
  assert.match(await call(1, 'wait', { lease: l, selector: 'iframe[title=picture] >> #pick' }), /is present/);
  // "iframe" alone matches both: the one read is named, and so is the other.
  const both = await call(1, 'snapshot', { lease: l, within: 'iframe' });
  assert.match(both, /2 frames match; this is match 1 \(iframe\[title="feedback"\]\)\. To read another, name it: iframe\[title="picture"\]\./);
  const dlg = await call(1, 'snapshot', { lease: l, within: 'iframe[title=picture] >> body' });
  assert.match(dlg, /Upload from Device/); assert.doesNotMatch(dlg, /Page feedback/);
  // The dialog's button opens a file chooser for a hidden input: the file goes through the chooser, or straight to the input.
  assert.match(await call(1, 'upload', { lease: l, target: 'iframe[title=picture] >> #pick', files: [file] }), /attached 1 file\(s\) through the file chooser/);
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.querySelectorAll("iframe")[1].contentDocument.title' }), 'got avatar.jpg');
  assert.match(await call(1, 'upload', { lease: l, target: 'iframe[title=picture] >> input[type=file]', files: [file] }), /attached 1 file\(s\) to/);
  await call(1, 'release', { lease: l });
});

test('upload through the button that opens a file chooser; a button that opens none says so', async () => {
  const file = path.join(TMP, 'cover.jpg'); fs.writeFileSync(file, 'jpg');
  const l = await acquire(1, 'chooser');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/chooser` });
  assert.match(await call(1, 'upload', { lease: l, target: 'text=Upload file', files: [file] }), /through the file chooser that text=Upload file opened/);
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.title' }), 'applied cover.jpg');
  await assert.rejects(call(1, 'upload', { lease: l, target: '#btn', files: [file, file] }), (e) => e.code === 'bad_args' && /takes one file/.test(e.message));
  await assert.rejects(call(1, 'upload', { lease: l, target: '#inert', files: [file] }), (e) => e.code === 'no_file_chooser' && /Nothing was attached|nothing was attached/.test(e.message));
  assert.match(await call(1, 'upload', { lease: l, target: '#decoy', files: [file] }), /attached 1 file\(s\) to #decoy/);
  await call(1, 'release', { lease: l });
});

test('release says a taken-over tab was left open; a lease is not ended for the time the PC was asleep; its end is explained', async () => {
  const id = await human.open(`${site.url}/page?id=theirs`);
  const l = await acquire(1, 'taker');
  await call(1, 'tab_take', { lease: l, match: 'id=theirs' });
  assert.match(await call(1, 'release', { lease: l }), new RegExp(`^released; taken-over tabs left open as they were: t1 \\(${id.slice(0, 6).toLowerCase()}\\); this lease had opened no tabs of its own$`));
  await human.send('Target.closeTarget', { targetId: id });
  // The clock jumps an hour while this process "did not run": the lease has a 1 min idle limit and must survive.
  const s = await acquire(1, 'sleeper', { ttlMinutes: 1 });
  const real = Date.now; Date.now = () => real() + 3600000;
  try { await sleep(6000); } finally { Date.now = real; }
  assert.ok(broker.leases.has(s), 'time asleep is not idle time');
  await call(1, 'release', { lease: s });
  // A lease that did expire: the next call without a lease id says when and why, not just "none is active".
  await acquire(56, 'short', { ttlMinutes: 0.02 });
  await until(() => ![...broker.leases.values()].some((x) => x.task === 'short'), 15000, 'short lease expired');
  await assert.rejects(call(56, 'tab_list', {}), (e) => e.code === 'no_lease' && /yours for task "short" ended at .*expired after/.test(e.message));
});

test('download: a connection that drops mid-file is continued from where it stopped; a blob the page may not read is saved by Chrome', async () => {
  const dir = path.join(TMP, 'downloads2');
  const l = await acquire(1, 'dl-drop', { browser: 'isolated' });
  await call(1, 'tab_open', { lease: l, url: `${site.url}/csp` });
  const out = path.join(dir, 'audio.mp3');
  assert.match(await call(1, 'download', { lease: l, url: `${site.url}/drop`, path: out }), /saved .*audio\.mp3 .*the connection dropped 1 time\(s\) and the file was continued/);
  const b = fs.readFileSync(out);
  assert.equal(b.length, 600000); assert.equal(b[199999], 1); assert.equal(b[200000], 2);
  await assert.rejects(call(1, 'download', { lease: l, url: `${site.url}/drop?norange`, path: path.join(dir, 'no.mp3') }), (e) => e.code === 'download_failed' && /does not continue a file part-way/.test(e.message));
  assert.equal(fs.existsSync(path.join(dir, 'no.mp3')), false);
  const blob = await call(1, 'eval', { lease: l, js: 'window.__u = URL.createObjectURL(new Blob(["kept in page"], { type: "text/plain" }))' });
  const saved = await call(1, 'download', { lease: l, url: blob, path: path.join(dir, 'blob.txt') });
  assert.match(saved, /saved .*blob\.txt .*security policy \(connect-src\) forbids script to read blob: links/);
  assert.equal(fs.readFileSync(path.join(dir, 'blob.txt'), 'utf8'), 'kept in page');
  await call(1, 'release', { lease: l });
});
