// Requests, files, DevTools, devices and the policies that confine them.
import { TMP, sleep, startProxy, until } from './helpers.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { Broker } from '../src/broker.js';
import { dispatch } from '../src/dispatch.js';
import { acquire, broker, call, cfg, human, rejectsWith, site } from './setup.js';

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

test('download: a blob the page revokes at once is still saved', async () => {
  const dir = path.join(TMP, 'downloads2');
  const l = await acquire(1, 'dl2', { browser: 'isolated' });
  await call(1, 'tab_open', { lease: l, url: `${site.url}/dl` });
  assert.match(await call(1, 'download', { lease: l, target: '#revoked', path: path.join(dir, 'r.txt') }), /saved/);
  assert.equal(fs.readFileSync(path.join(dir, 'r.txt'), 'utf8'), 'gone at once');
  await call(1, 'release', { lease: l });
});

test('a task confined to a scope may still blank its tab or open a local file', async () => {
  const l = await acquire(1, 'scoped-blank', { allowedSites: ['127.0.0.1'] });
  await call(1, 'tab_open', { lease: l, url: `${site.url}/page?id=s` });
  assert.match(await call(1, 'navigate', { lease: l, url: 'about:blank' }), /about:blank/);
  assert.match(await call(1, 'eval', { lease: l, js: '1 + 1' }), /2/);
  await assert.rejects(call(1, 'navigate', { lease: l, url: 'https://example.com/' }), rejectsWith('out_of_scope'));
  await call(1, 'release', { lease: l });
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
