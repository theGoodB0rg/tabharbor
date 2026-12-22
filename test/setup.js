// Shared by the in-process tests: one broker on a private headless Chrome, and a stand-in for the user. Each test file is
// its own process with its own state folder and browser, so files can run at the same time.
import { CHROME_ARGS, cleanupTmp, outsider, profileDir, sleep, startSite, until } from './helpers.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { Broker } from '../src/broker.js';
import { dispatch } from '../src/dispatch.js';

export const cfg = (extra = {}) => ({
  defaultBrowser: 'main', chromePath: null, pythonPath: 'no-such-python', leaseTtlMinutes: 15, maxTabsPerLease: 10, notifyOnHandoff: false, handoffMaxMinutes: 60, isolated: { headless: !process.env.TH_HEADED, args: ['--site-per-process'], proxyBypassList: '<-loopback>' },
  browsers: { main: { userDataDir: profileDir('main'), args: CHROME_ARGS }, second: { userDataDir: profileDir('second'), args: CHROME_ARGS } }, ...extra,
});
export const wsOf = (name) => { const [port, p] = fs.readFileSync(path.join(profileDir(name), 'DevToolsActivePort'), 'utf8').trim().split('\n'); return `ws://127.0.0.1:${port}${p}`; };
export const rejectsWith = (code) => (e) => { assert.equal(e.code, code, `expected ${code}, got ${e.code}: ${e.message}`); return true; };

export let site, broker, human, humanTab;
export const call = (conn, name, params) => dispatch(broker, conn, name, params).then((r) => r.text);
export const acquire = async (conn, task, extra) => (await dispatch(broker, conn, 'acquire', { task, ...extra })).lease;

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
export const ours = async () => (await human.pages()).filter((p) => p.url.startsWith(site.url) && p.targetId !== humanTab).length;
