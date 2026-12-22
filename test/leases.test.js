// Leases and tab ownership: who holds what, taking over, limits, cleanup.
import { CHROME_ARGS, TMP, outsider, profileDir, sleep, until } from './helpers.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { Broker } from '../src/broker.js';
import { dispatch } from '../src/dispatch.js';
import { findChrome } from '../src/config.js';
import { acquire, broker, call, cfg, human, humanTab, ours, rejectsWith, site, wsOf } from './setup.js';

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
