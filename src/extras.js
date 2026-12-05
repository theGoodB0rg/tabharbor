// Optional capabilities that act on one tab through its public interface (send/evaluate/on). Kept out of tab.js so
// the core driver stays small and these only load when their pack is used. Each function returns a string for the
// agent. Everything here is scoped to the lease's own tab session, so it never changes the user's other tabs.
import fs from 'node:fs';
import { Err } from './errors.js';
import { toText } from './format.js';
import { outputPath, redactHeaders } from './policy.js';
import { Interceptor } from './intercept.js';

const DEVICES = {
  'iphone-15': { width: 393, height: 852, mobile: true, ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' },
  'pixel-8': { width: 412, height: 915, mobile: true, ua: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36' },
  'ipad': { width: 820, height: 1180, mobile: true, ua: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' },
  'desktop': { width: 1280, height: 800, mobile: false, ua: null },
};

// ---- emulation ----------------------------------------------------------------------------------------------
export async function emulate(tab, { device, width, height, deviceScaleFactor = 0, mobile, userAgent, reset } = {}) {
  if (reset) {
    await tab.setViewport(null).catch(() => {});
    await tab.send('Emulation.setUserAgentOverride', { userAgent: '' }).catch(() => {});
    return 'emulation reset to the real device';
  }
  let w = width, h = height, m = mobile, ua = userAgent, name = null;
  if (device) {
    name = deviceFor(device);
    const d = DEVICES[name];
    w ??= d.width; h ??= d.height; m ??= d.mobile; ua ??= d.ua;
  }
  if (w == null || h == null) throw new Err('bad_args', 'emulate needs a device, or width and height.');
  await tab.setViewport({ width: Math.round(w), height: Math.round(h), deviceScaleFactor, mobile: !!m });
  if (ua) await tab.send('Emulation.setUserAgentOverride', { userAgent: ua });
  const asked = name && name !== String(device).toLowerCase() ? ` (the closest preset to "${device}")` : '';
  return `emulating ${name || `${w}x${h}`}${asked}${m ? ' (mobile)' : ''}${ua ? ' with its user agent' : ''}`;
}

/** The preset for a device as people name it: "iPhone 14", "phone", "Galaxy S23", "tablet", "laptop". */
function deviceFor(device) {
  const d = String(device).toLowerCase().trim();
  if (DEVICES[d]) return d;
  if (/iphone|ios|^phone$|^mobile$|^smartphone$/.test(d)) return 'iphone-15';
  if (/pixel|android|galaxy|samsung/.test(d)) return 'pixel-8';
  if (/ipad|tablet/.test(d)) return 'ipad';
  if (/desktop|laptop|pc|mac/.test(d)) return 'desktop';
  throw new Err('bad_args', `Unknown device "${device}". Presets: ${Object.keys(DEVICES).join(', ')} (or "phone", "android", "tablet", "laptop"), or pass width and height.`);
}

export async function geolocation(tab, { latitude, longitude, accuracy = 20, clear } = {}) {
  if (clear) { await tab.send('Emulation.clearGeolocationOverride'); return 'geolocation override cleared'; }
  if (latitude == null || longitude == null) throw new Err('bad_args', 'geolocation needs latitude and longitude, or clear:true.');
  await tab.send('Emulation.setGeolocationOverride', { latitude, longitude, accuracy });
  return `geolocation set to ${latitude}, ${longitude}`;
}

export async function timezone(tab, { timezone } = {}) {
  if (!timezone) throw new Err('bad_args', 'timezone needs an IANA timezone id, e.g. "Europe/Berlin".');
  try { Intl.DateTimeFormat(undefined, { timeZone: timezone }); }   // throws RangeError for an unknown zone
  catch { throw new Err('bad_args', `"${timezone}" is not a valid IANA timezone id.`); }
  await tab.send('Emulation.setTimezoneOverride', { timezoneId: timezone });
  return `timezone set to ${timezone}`;
}

export async function offline(tab, { offline = true } = {}) {
  await tab.send('Network.enable').catch(() => {});
  await tab.send('Network.emulateNetworkConditions', { offline: !!offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  return offline ? 'the tab is now offline' : 'the tab is back online';
}

// ---- pdf ----------------------------------------------------------------------------------------------------
export async function pdf(tab, { path: out, landscape = false } = {}) {
  const { data } = await tab.send('Page.printToPDF', { landscape, printBackground: true }, 30000);
  if (!out) return { text: `PDF is ${Math.round(data.length * 3 / 4 / 1024)} kB; pass "path" to save it (base64 is too large to return).` };
  const file = outputPath(out, 'pdf path');
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  return `saved ${file}`;
}

// ---- cookies ------------------------------------------------------------------------------------------------
export async function cookies(tab, { action = 'get', name, value, url, domain, path: cpath = '/' } = {}, cfg = {}) {
  if (action === 'get') {
    const { cookies: cs } = await tab.send('Network.getCookies', url ? { urls: [url] } : {});
    const rows = cs.filter((c) => !name || c.name === name).filter((c) => !domain || c.domain.includes(domain))
      .map((c) => ({ name: c.name, value: cfg.showSecretHeaders ? c.value : `(${c.value.length} chars)`, domain: c.domain, path: c.path, httpOnly: !!c.httpOnly, secure: !!c.secure, expires: c.expires > 0 ? new Date(c.expires * 1000).toISOString().slice(0, 10) : 'session' }));
    return rows.length ? toText(rows) : 'no matching cookies';
  }
  if (action === 'set') {
    if (!name || value == null) throw new Err('bad_args', 'cookies set needs name and value.');
    const target = url || tab.url;
    const ok = await tab.send('Network.setCookie', { name, value: String(value), url: target, domain, path: cpath });
    if (!ok.success) throw new Err('cookie_rejected', `The browser rejected that cookie for ${target}.`);
    return `cookie ${name} set for ${domain || new URL(target).host}`;
  }
  if (action === 'delete') {
    if (!name) throw new Err('bad_args', 'cookies delete needs a name.');
    await tab.send('Network.deleteCookies', { name, url: url || tab.url, domain, path: cpath });
    return `cookie ${name} deleted`;
  }
  throw new Err('bad_args', 'cookies action must be get, set or delete.');
}

// ---- send a request with the tab's session ------------------------------------------------------------------
// Runs in the page, so it carries the page's cookies and origin: the standard way to call the app's own API as the
// logged-in user. Cross-origin targets are still subject to the browser's CORS rules, like any page script.
export async function request(tab, { method = 'GET', url, headers, body } = {}, cfg = {}) {
  if (!url) throw new Err('bad_args', 'request needs a url.');
  const r = await tab.evaluate(`(async () => {
    const started = Date.now();
    try {
      const res = await fetch(${JSON.stringify(url)}, { method: ${JSON.stringify(method)}, headers: ${JSON.stringify(headers || {})}, ${body != null ? `body: ${JSON.stringify(String(body))},` : ''} credentials: 'include', redirect: 'manual' });
      const h = {}; res.headers.forEach((v, k) => h[k] = v);
      const text = await res.text();
      return { status: res.status, type: res.type, ms: Date.now() - started, headers: h, bodyText: text.slice(0, 20000), bodyLen: text.length };
    } catch (e) { return { error: String(e && e.message || e) }; }
  })()`);
  if (r.error) throw new Err('request_failed', `fetch failed: ${r.error}. Cross-origin responses are blocked by the browser's CORS rules; use this for the page's own origin and APIs that allow it.`);
  const hdr = Object.entries(redactHeaders(cfg, r.headers)).map(([k, v]) => `  ${k}: ${v}`).join('\n');
  return `${method} ${url}\nstatus: ${r.status}${r.type === 'opaqueredirect' ? ' (redirect)' : ''}   ${r.ms}ms   ${r.bodyLen} body chars\nresponse headers:\n${hdr}\nbody:\n${r.bodyText}${r.bodyLen > 20000 ? '\n… truncated at 20000 chars' : ''}`;
}

// ---- route: block, or replace the response for matching requests --------------------------------------------
// For testing error states, stubbing endpoints, or keeping a page from sending something (analytics hits). Rules
// belong to the lease: they cover every tab it has and every tab it opens later, from that tab's first request.
export async function route(lease, { url, block, status, body, contentType = 'application/json', remove } = {}) {
  if (remove) { const n = lease.routes.length; lease.routes = []; await Interceptor.applyAll(lease); return `removed ${n} route rule(s)`; }
  if (!url) throw new Err('bad_args', 'route needs a url substring to match (or remove:true).');
  if (!block && status == null && body == null) throw new Err('bad_args', 'route needs block:true, or a status and/or body to return.');
  lease.routes.push({ url, block, status, body, contentType });
  await Interceptor.applyAll(lease);
  const tabs = lease.tabs.size ? `its ${lease.tabs.size} open tab(s) and any it opens` : 'every tab it opens, from the first request';
  return `routing ${url}: ${block ? 'blocked' : `${status ?? 200} with ${body ? `${body.length} byte body` : 'empty body'}`}. ${lease.routes.length} rule(s) active for this lease, covering ${tabs}.`;
}
