// What agents are not allowed to do, in one place. Everything here is enforced in the daemon, so no agent,
// prompt-injected page, or misbehaving client can talk its way around it.
import { Err } from './errors.js';

const SCHEMES = new Set(['http:', 'https:', 'file:', 'data:', 'about:']);   // not chrome://, devtools://, javascript:, extensions
const SECRET_HEADERS = /^(cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token|x-csrf-token)$/i;

export function normalizeUrl(url) { return /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : 'https://' + url; }

/** "bank.com" matches that host and its subdomains; "*.bank.com" only subdomains. */
function hostBlocked(host, patterns) {
  host = host.toLowerCase();
  return patterns.find((p) => { p = p.toLowerCase(); return p.startsWith('*.') ? host.endsWith(p.slice(1)) : host === p || host.endsWith('.' + p); });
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
    if (!spec) { if (k === 'detached') continue; throw new Err('bad_args', `${tool.name} has no parameter "${k}".`); }
    if (v === undefined || v === null) continue;
    const ok = spec.type === 'array' ? Array.isArray(v) && v.every((x) => typeof x === 'string') : typeof v === spec.type;
    if (!ok) throw new Err('bad_args', `${tool.name}: "${k}" must be ${spec.type === 'array' ? 'an array of strings' : `a ${spec.type}`}.`);
    if (spec.enum && !spec.enum.includes(v)) throw new Err('bad_args', `${tool.name}: "${k}" must be one of ${spec.enum.join(', ')}.`);
    if (typeof v === 'string' && v.length > 1_000_000) throw new Err('bad_args', `${tool.name}: "${k}" is too large.`);
  }
}
