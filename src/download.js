// Save a file with a tab's login. The daemon fetches the file itself, sending only the cookies Chrome holds for that
// exact URL, and streams it to disk. Redirects are followed by hand so the user's policy and the task's scope are
// checked again at every hop and cookies are worked out afresh for each one: a cookie never travels to a host it
// does not belong to. No browser-wide setting (such as Chrome's download folder) is touched.
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Err } from './errors.js';
import { checkScope, checkUrl, headerFor, outputPath, rateWait } from './policy.js';

const MAX_HOPS = 10;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function download(tab, { path: out, url, target, timeoutMs = 15000 } = {}, cfg = {}, lease = null) {
  if (!url && !target) throw new Err('bad_args', 'download needs a url, or a target to take the link from or to click.');
  const dest = outputPath(out, 'download path');
  let note = '';
  if (!url) {
    // A link or media element already says where the file is; anything else has to be clicked to find out.
    url = await tab.onElement(target, `let u = this.href ?? this.currentSrc ?? this.src; if (typeof u !== 'string') u = u?.baseVal;
      return u && !/^javascript:/i.test(u) && u.split('#')[0] !== location.href.split('#')[0] ? u : null;`);
    if (!url) ({ url, note } = await clickForDownload(tab, target, timeoutMs));
  }
  url = new URL(url, tab.url).href;
  const res = await fetchWithSession(tab, url, cfg, lease);
  const max = cfg.maxDownloadMB * 1048576;
  if (Number(res.headers.get('content-length')) > max) throw new Err('too_large', `The file is ${mb(res.headers.get('content-length'))}, over the ${cfg.maxDownloadMB} MB limit (maxDownloadMB).`);
  const file = isFolder(dest, out) ? freeName(dest, fileName(res, url)) : dest;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const part = `${file}.part`;
  let bytes = 0;
  try {
    await pipeline(Readable.fromWeb(res.body), async function* (src) {
      for await (const chunk of src) {
        bytes += chunk.length;
        if (bytes > max) throw new Err('too_large', `The file is over the ${cfg.maxDownloadMB} MB limit (maxDownloadMB); nothing was kept.`);
        yield chunk;
      }
    }, fs.createWriteStream(part, { mode: 0o600 }));
    fs.renameSync(part, file);
  } catch (e) { fs.rmSync(part, { force: true }); throw e; }
  return `saved ${file} (${mb(bytes)}, ${res.headers.get('content-type') || 'unknown type'}) from ${new URL(url).host || url.slice(0, 30)}${note}`;
}

/** Click a target and catch the download it starts. Chrome's own copy is cancelled where Chrome names it. */
async function clickForDownload(tab, target, timeoutMs) {
  const mark = tab.dev.mark();
  await tab.click(target);
  for (const end = Date.now() + timeoutMs; ;) {
    const d = tab.dev.downloadSince(mark);
    if (d) {
      const cancelled = d.guid ? await tab.cancelDownload(d.guid).then(() => true, () => false) : false;
      return { url: d.url, note: cancelled ? '' : '\nChrome may also have saved its own copy in its Downloads folder.' };
    }
    if (Date.now() > end) throw new Err('no_download', `Clicking ${target} started no download within ${timeoutMs}ms. If the page now shows a link, download that; network lists what the page requested.`);
    await sleep(150);
  }
}

/** GET a URL the way the tab would: its cookies for that URL, its user agent, and a referrer no more detailed than a
 *  browser would send. data: URLs are decoded; blob: URLs only exist inside the page, so they are read there. */
async function fetchWithSession(tab, url, cfg, lease) {
  if (url.startsWith('blob:')) return fetchBlob(tab, url, cfg);
  if (url.startsWith('data:')) return fetch(url);
  const ua = await tab.evaluate('navigator.userAgent').catch(() => undefined);
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Err('blocked_url', `download only fetches http(s), data: and blob: URLs, not ${u.protocol}`);
    checkUrl(cfg, url, 'download'); checkScope(lease, url, 'download');
    await rateWait(lease);
    const { cookies } = await tab.send('Network.getCookies', { urls: [url] });
    const headers = { ...(ua && { 'user-agent': ua }), ...(cookies.length && { cookie: cookies.map((c) => `${c.name}=${c.value}`).join('; ') }), ...referrer(tab.url, u), ...headerFor(lease?.header, lease?.allowed, url) };
    let res;
    try { res = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(300000) }); }
    catch (e) { throw new Err('download_failed', `Could not fetch ${u.host}: ${e.cause?.code || e.message}`); }
    const next = res.status >= 300 && res.status < 400 && res.headers.get('location');
    if (next) { url = new URL(next, url).href; continue; }
    if (!res.ok) throw new Err('download_failed', `${u.host} answered ${res.status} ${res.statusText}. A signed link may have expired or be single-use; get a fresh one from the page.`);
    return res;
  }
  throw new Err('download_failed', `More than ${MAX_HOPS} redirects.`);
}

async function fetchBlob(tab, url, cfg) {
  const r = await tab.evaluate(`(async () => {
    const b = await (await fetch(${JSON.stringify(url)})).blob();
    if (b.size > ${cfg.maxDownloadMB * 1048576}) return { tooLarge: b.size };
    const data = await new Promise((ok, no) => { const f = new FileReader(); f.onload = () => ok(f.result); f.onerror = no; f.readAsDataURL(b); });
    return { data, type: b.type };
  })()`).catch((e) => { throw new Err('download_failed', `The page no longer holds ${url} (blob links die with their page): ${e.message}`); });
  if (r.tooLarge) throw new Err('too_large', `The file is ${mb(r.tooLarge)}, over the ${cfg.maxDownloadMB} MB limit (maxDownloadMB).`);
  return fetch(r.data);
}

/** The Referer a browser sends by default (strict-origin-when-cross-origin): the full page URL to its own origin,
 *  only the origin elsewhere, nothing from https to http. */
function referrer(pageUrl, to) {
  let from; try { from = new URL(pageUrl); } catch { return {}; }
  if (!/^https?:$/.test(from.protocol) || (from.protocol === 'https:' && to.protocol === 'http:')) return {};
  return { referer: from.origin === to.origin ? from.href.split('#')[0] : `${from.origin}/` };
}

const mb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.ceil(n / 1024)} kB`);
const isFolder = (dest, raw) => /[\\/]$/.test(raw) || (fs.existsSync(dest) && fs.statSync(dest).isDirectory());

/** The server's file name (Content-Disposition), else the URL's last segment, made safe for any filesystem. */
function fileName(res, url) {
  const cd = res.headers.get('content-disposition') || '';
  let name = /filename\*\s*=\s*[^']*''([^;]+)/i.exec(cd)?.[1];
  if (name) { try { name = decodeURIComponent(name); } catch {} }
  name ||= /filename\s*=\s*"?([^";]+)"?/i.exec(cd)?.[1];
  if (!name) { try { name = decodeURIComponent(new URL(url).pathname.split('/').pop()); } catch {} }
  name = path.basename(String(name || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')).replace(/^\.+/, '').slice(0, 150);
  return name || 'download';
}

/** A name in `dir` that does not overwrite anything: "report.docx", else "report (2).docx", … */
function freeName(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const { name: stem, ext } = path.parse(name);
  for (let i = 1; ; i++) {
    const p = path.join(dir, i === 1 ? name : `${stem} (${i})${ext}`);
    if (!fs.existsSync(p) && !fs.existsSync(`${p}.part`)) return p;
  }
}
