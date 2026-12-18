// What agents are not allowed to do, in one place. Everything here is enforced in the daemon, so no agent,
// prompt-injected page, or misbehaving client can talk its way around it.
import fs from 'node:fs';
import path from 'node:path';
import { Err } from './errors.js';

/** Where a tool may write a file: an absolute path (relative ones would land wherever the daemon happens to run).
 *  Its folder is created. Returns the normalised path. */
export function outputPath(p, what = 'path') {
  if (!p || !path.isAbsolute(p)) throw new Err('bad_args', `${what} must be an absolute path.`);
  const out = path.normalize(p);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  return out;
}

// Not chrome://, devtools://, javascript:, extensions. chrome-error: is where a failed load leaves a tab: nothing can be
// opened there, but a task must be able to look at it (screenshot, network) and hand it to the user.
const SCHEMES = new Set(['http:', 'https:', 'file:', 'data:', 'about:', 'chrome-error:']);
const SECRET_HEADERS = /^(cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token|x-csrf-token)$/i;

export function normalizeUrl(url) { return /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : 'https://' + url; }

/** A proxy a lease routes through (e.g. Caido). "" / none / off / false disable it; a bare host:port becomes an
 *  http proxy; a scheme (http://, socks5://) is kept. Returns a Chrome proxyServer string, or null. */
export function normalizeProxy(p) {
  if (p === true) throw new Err('bad_args', 'proxy must be a host:port string (e.g. "127.0.0.1:8080"), not a boolean.');
  const s = String(p ?? '').trim();
  if (!s || /^(none|off|false|0|no)$/i.test(s)) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    if (!/^[^\s/]+:\d+$/.test(s)) throw new Err('bad_args', `proxy "${p}" must be host:port (e.g. "127.0.0.1:8080") or a full URL (e.g. "socks5://127.0.0.1:1080").`);
    return 'http://' + s;
  }
  return s;
}

/** "bank.com" matches that host and its subdomains; "*.bank.com" only subdomains. */
function hostMatch(host, patterns) {
  host = host.toLowerCase();
  return patterns.find((p) => { p = p.toLowerCase(); return p.startsWith('*.') ? host.endsWith(p.slice(1)) : host === p || host.endsWith('.' + p); });
}
const hostBlocked = hostMatch;

/** A lease may be confined to an allowlist of hosts (e.g. a bounty's scope). Throws when a URL is off that list. */
export function checkScope(lease, url, action = 'open') {
  if (!lease?.allowed?.length) return;
  let host; try { host = new URL(normalizeUrl(url)).hostname; } catch { return; }
  if (!host) return;   // about:blank, a local file, data: — no site, so nothing a site scope could be about
  if (!hostMatch(host, lease.allowed)) throw new Err('out_of_scope', `${host} is not in this task's allowed scope (${lease.allowed.join(', ')}); agents may not ${action} it.`);
}

/** A token-bucket rate limit per lease. Waits for a slot (bounded), so bursts are smoothed instead of failing. */
export async function rateWait(lease, max = 60000) {
  const r = lease?.rate;
  if (!r) return;
  const now = Date.now();
  // Burst capacity is small, so "N per minute" means evenly spaced, not N all at once then a wait.
  r.tokens = Math.min(r.burst, r.tokens + (now - r.last) / 60000 * r.perMin);
  r.last = now;
  if (r.tokens >= 1) { r.tokens -= 1; return; }
  const waitMs = Math.ceil((1 - r.tokens) / r.perMin * 60000);
  if (waitMs > max) throw new Err('rate_limited', `This task's rate limit (${r.perMin}/min) needs a ${Math.round(waitMs / 1000)}s wait, over the ${max / 1000}s cap.`);
  await new Promise((res) => setTimeout(res, waitMs));
  r.tokens = 0; r.last = Date.now();
}

/** The lease header to add to a request for `url`, or null: every request when the lease has no scope, otherwise
 *  only requests to its allowed hosts (an identifying header has no business going to third parties). */
export function headerFor(header, allowed, url) {
  if (!header) return null;
  if (!allowed?.length) return header;
  let host; try { host = new URL(url).hostname; } catch { return null; }
  return hostMatch(host, allowed) ? header : null;
}

/** Parse a header given as {Name:value} or "Name: value" into a plain object, or null. */
export function parseHeader(h) {
  if (!h) return null;
  if (typeof h === 'object') return h;
  const i = String(h).indexOf(':');
  if (i < 0) throw new Err('bad_args', 'header must be "Name: value" or an object.');
  return { [String(h).slice(0, i).trim()]: String(h).slice(i + 1).trim() };
}

/** Throws if agents may not be on this URL. `action` only shapes the message. */
export function checkUrl(cfg, url, action = 'open') {
  let u; try { u = new URL(normalizeUrl(url)); } catch { throw new Err('bad_args', `Not a valid URL: ${url}`); }
  const internal = u.protocol === 'chrome:' || u.protocol === 'devtools:' || u.protocol === 'chrome-extension:';
  if (internal && !cfg.allowBrowserPages) throw new Err('blocked_url', `Browser-internal pages (${u.protocol}) are off unless "allowBrowserPages": true is set in the config.`);
  if (!internal && !SCHEMES.has(u.protocol)) throw new Err('blocked_url', `Agents may not ${action} ${u.protocol} URLs. To run script in a page use eval or inject, which are audited.`);
  if (u.protocol === 'file:' && !cfg.allowFileUrls) throw new Err('blocked_url', 'file: URLs are disabled. Set "allowFileUrls": true in the config to permit them.');
  const hit = hostBlocked(u.hostname, cfg.blockedSites || []);
  if (hit) throw new Err('blocked_site', `${u.hostname} is on the user's blocked list (${hit}); agents may not ${action} it. Do not try to reach it another way.`);
}

/** Credentials in headers are shown as present, not in the clear, unless the user opted in. */
export function redactHeaders(cfg, headers) {
  if (cfg.showSecretHeaders) return headers || {};
  return Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k, SECRET_HEADERS.test(k) ? `(hidden, ${String(v).length} chars)` : v]));
}

/** Reject arguments that do not match a tool's declared schema: unknown names or wrong types. */
export function checkArgs(tool, params) {
  for (const [k, v] of Object.entries(params)) {
    const spec = tool.params[k];
    if (!spec) { if (k === 'detached') continue; throw new Err('bad_args', `${tool.name} has no parameter "${k}". It takes: ${Object.keys(tool.params).join(', ')}.`); }
    if (v === undefined || v === null) continue;
    const item = spec.items?.type || 'string';
    const ok = spec.type === 'array' ? Array.isArray(v) && v.every((x) => typeof x === item && x !== null) : typeof v === spec.type;
    if (!ok) throw new Err('bad_args', `${tool.name}: "${k}" must be ${spec.type === 'array' ? `an array of ${item}s` : `a ${spec.type}`}.`);
    if (spec.enum && !spec.enum.includes(v)) throw new Err('bad_args', `${tool.name}: "${k}" must be one of ${spec.enum.join(', ')}.`);
    if (typeof v === 'string' && v.length > 1_000_000) throw new Err('bad_args', `${tool.name}: "${k}" is too large.`);
  }
}
