// Save a file with a tab's login. The daemon fetches the file itself, sending only the cookies Chrome holds for that
// exact URL, and streams it to disk. Redirects are followed by hand so the user's policy and the task's scope are
// checked again at every hop and cookies are worked out afresh for each one: a cookie never travels to a host it
// does not belong to. Of Chrome's settings, only its download events are switched on; where and whether Chrome saves
// files is left as the user set it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { Err } from './errors.js';
import { checkScope, checkUrl, headerFor, outputPath, rateWait } from './policy.js';
import { HOME } from './config.js';

const MAX_HOPS = 10, MAX_RESUMES = 3;
// URLs that name a file. Opened in the browser, they are what download managers (IDM's extension) watch for and take,
// with a dialog on the user's screen, whatever Tabharbor does inside the tab. So they are not opened in the browser:
// the daemon fetches them with the tab's login, where no browser extension can see the request.
const FILE_URL = /\.(pdf|zip|rar|7z|gz|tgz|bz2|xz|tar|exe|msi|msix|dmg|pkg|deb|rpm|apk|iso|img|bin|mp4|m4v|mkv|mov|avi|wmv|webm|flv|mp3|m4a|aac|wav|flac|ogg|wma|docx?|xlsx?|pptx?|odt|ods|odp|rtf|csv|epub|psd|torrent)$/i;

/** Where files of a task go when the agent did not say: ~/.tabharbor/downloads/<task>. */
export function taskDir(lease) {
  const dir = path.join(HOME, 'downloads', String(lease?.task || 'task').replace(/[^\w.-]+/g, '_').slice(0, 60));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Files Chrome shows itself, in its PDF viewer or media player. Such a file is shown in the tab from Tabharbor's own
// copy (a file: URL), so the user sees it there and still no download manager ever sees a request for it.
const VIEWABLE = /^(application\/pdf|video\/(mp4|webm|ogg)|audio\/(mpeg|mp3|mp4|aac|ogg|opus|wav|x-wav|wave|webm|flac|x-flac))$/;
const VIEW_EXT = { '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.flac': 'audio/flac' };
/** The type Chrome would show this file as, or null if Chrome would not show it. A server that sends a PDF as
 *  application/octet-stream is common, so the file's extension counts too. */
export function viewable(mime, file = '') {
  const m = String(mime || '').split(';')[0].trim().toLowerCase();
  return VIEWABLE.test(m) ? m : VIEW_EXT[path.extname(file).toLowerCase()] || null;
}
/** Show a saved file in the tab, and say so in the words an agent needs: where the file is, and how to read it. */
export async function showSaved(tab, file, mime, before) {
  await tab.navigate(pathToFileURL(file).href);
  return `It is shown in the tab from that copy, in Chrome's own ${mime === 'application/pdf' ? 'PDF viewer' : 'media player'}. snapshot and text cannot read inside the viewer: read ${file} itself for the content. back returns to ${before}.`;
}

/** If `url` names a file, fetch it outside the browser into the task's folder and say so; null if it is not a file
 *  URL, or turned out to be a page (which the caller then opens in the tab as usual). A file Chrome can show (a PDF,
 *  audio, video) is then shown in the tab from the saved copy. */
export async function saveIfFile(tab, url, cfg, lease) {
  let u; try { u = new URL(url, /^https?:/.test(tab.url) ? tab.url : undefined); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || !FILE_URL.test(u.pathname)) return null;
  const dir = taskDir(lease);
  // An error answer (404, a sign-in redirect loop) is opened in the tab like any page, so the agent sees it.
  const saved = await save(tab, u.href, { dest: dir, out: dir + path.sep, cfg, lease, onlyFile: true })
    .catch((e) => { if (e.code === 'download_failed') return null; throw e; });
  if (!saved) return null;
  const head = `${u.href} is a file, not a page. Tabharbor fetched it directly with the tab's login, not through the browser (so no download manager took it), and ${saved.text}.`;
  const before = tab.url, shown = viewable(saved.type, saved.file);
  return shown ? `${head} ${await showSaved(tab, saved.file, shown, before)}` : `${head} The tab is still on ${before}.`;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function download(tab, { path: out, url, target, timeoutMs = 15000 } = {}, cfg = {}, lease = null) {
  if (!url && !target) throw new Err('bad_args', 'download needs a url, or a target to take the link from or to click.');
  const dest = outputPath(out, 'download path');
  if (!url) {
    // A link or media element already says where the file is; anything else has to be clicked to find out.
    url = await tab.onElement(target, `let u = this.href ?? this.currentSrc ?? this.src; if (typeof u !== 'string') u = u?.baseVal;
      return u && !/^javascript:/i.test(u) && u.split('#')[0] !== location.href.split('#')[0] ? u : null;`);
    if (!url) return clickDownload(tab, target, timeoutMs, { dest, out, cfg, lease });
  }
  // A blob the page's own security policy forbids script to read is saved by Chrome instead (see blobViaChrome).
  return (await save(tab, url, { dest, out, cfg, lease }).catch((e) => { if (e.code !== 'blob_blocked') throw e; return blobViaChrome(tab, url, e.directive, { dest, out }); })).text;
}

/** Fetch `url` with the tab's login and write it to dest (a file, or a folder to keep the server's name).
 *  Returns { file, type, text }, or null when onlyFile is set and the answer is a page. */
async function save(tab, url, { dest, out, cfg, lease, onlyFile = false }) {
  url = new URL(url, tab.url).href;
  let res = await fetchWithSession(tab, url, cfg, lease);
  // Asked for a file but given a page (a sign-in wall, an error page): the caller opens it in the tab instead.
  if (onlyFile && /html|xhtml/i.test(res.headers.get('content-type') || '')) { await res.body?.cancel().catch(() => {}); return null; }
  const max = cfg.maxDownloadMB * 1048576;
  if (Number(res.headers.get('content-length')) > max) throw new Err('too_large', `The file is ${mb(res.headers.get('content-length'))}, over the ${cfg.maxDownloadMB} MB limit (maxDownloadMB).`);
  const file = isFolder(dest, out) ? freeName(dest, fileName(res.headers.get('content-disposition'), url)) : dest;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const part = `${file}.part`;
  const type = res.headers.get('content-type') || 'unknown type', total = Number(res.headers.get('content-length')) || 0;
  let bytes = 0, resumed = 0;
  const sink = fs.createWriteStream(part, { mode: 0o600 });
  try {
    for (;;) {
      try {
        for await (const chunk of res.body) {
          bytes += chunk.length;
          if (bytes > max) throw new Err('too_large', `The file is over the ${cfg.maxDownloadMB} MB limit (maxDownloadMB); nothing was kept.`);
          if (!sink.write(chunk)) await once(sink, 'drain');
        }
        break;
      } catch (e) {
        if (e instanceof Err) throw e;
        // The connection ended in the middle of the file (seen on a 7 MB Drive audio link, reported only as
        // "terminated"). What has arrived is kept and the rest is asked for from that byte on, a few times.
        const why = e.name === 'TimeoutError' ? 'it took over 5 minutes' : `the connection dropped (${e.cause?.code || e.cause?.message || e.message})`;
        const got = `${mb(bytes)}${total ? ` of ${mb(total)}` : ''} had arrived from ${new URL(url).host}`;
        if (!/^https?:/.test(url) || !bytes || resumed >= MAX_RESUMES) throw new Err('download_failed', `${why} when ${got}${resumed ? `, after ${resumed} resume(s)` : ''}. Nothing was kept. Call download again; if the link is signed or single-use, get a fresh one from the page first.`);
        resumed++;
        res = await fetchWithSession(tab, url, cfg, lease, { range: `bytes=${bytes}-` });
        if (res.status !== 206) { await res.body?.cancel().catch(() => {}); throw new Err('download_failed', `${why} when ${got}, and the server does not continue a file part-way (it answered ${res.status} to a Range request). Nothing was kept. Call download again.`); }
      }
    }
    await new Promise((ok, no) => { sink.once('error', no); sink.end(ok); });
    fs.renameSync(part, file);
  } catch (e) { sink.destroy(); fs.rmSync(part, { force: true }); throw e; }
  return { file, type, text: `saved ${file} (${mb(bytes)}, ${type}) from ${new URL(url).host || url.slice(0, 30)}${resumed ? `; the connection dropped ${resumed} time(s) and the file was continued from where it stopped` : ''}` };
}

// Pages often revoke a blob: link the moment they have clicked it, so it is held for a minute and can still be read.
const HOLD_BLOBS = `(() => { if (URL.__tabharborHeld) return; const revoke = URL.revokeObjectURL.bind(URL);
  URL.revokeObjectURL = (u) => setTimeout(() => revoke(u), 60000); URL.__tabharborHeld = true; })()`;

/** Click a target and save the file it starts. Whatever announced the file (Chrome's download, a response sent as an
 *  attachment, or a file response stopped by something outside the page), Tabharbor fetches it itself. Chrome's own
 *  copy is cancelled only once that has worked, and is used instead when it has not (a single-use link). */
async function clickDownload(tab, target, timeoutMs, ctx) {
  const mark = tab.dev.mark();
  await tab.everyFrame(HOLD_BLOBS);
  const chrome = await watchDownloads(tab);
  let caught = null;
  tab.fileWaiter = (f) => { caught = f; };   // a file response the tab's interceptor took before Chrome saw it
  try {
    await tab.click(target);
    let d = await until(async () => caught || (await chrome.find()) || tab.dev.downloadSince(mark), timeoutMs);
    if (d && d === caught) return place(caught, ctx);
    // A stopped response is also what Chrome's own download looks like for a moment, before Chrome announces it.
    if (d?.stopped) d = (await until(() => chrome.find(), 1000)) || d;
    if (!d) throw new Err('no_download', `Clicking ${target} started no download within ${timeoutMs}ms: Chrome announced none and no file arrived. If the page now shows a link, download that; network lists what the page requested.`);
    let saved, failure;
    try { saved = (await save(tab, d.url, ctx)).text; } catch (e) { if (!d.guid || ['out_of_scope', 'blocked_url', 'blocked_site', 'too_large'].includes(e.code)) throw e; failure = e; }
    const c = d.guid && chrome.get(d.guid);
    if (saved) {
      if (c?.state === 'inProgress') await tab.cancelDownload(d.guid).catch(() => {});
      if (tab.isolated) { if (c?.filePath) fs.rmSync(c.filePath, { force: true }); return saved; }   // Tabharbor's own temp copy
      return saved + (c?.state === 'completed' ? `\nChrome had already saved its own copy too${c.filePath ? `: ${c.filePath}` : ', in its download folder'}.`
        : d.stopped || c?.state === 'canceled' ? `\nThe browser's own download was taken by something outside the page. ${who(tab)}` : '');
    }
    // Fetching it again failed (a single-use link, a blob already gone): Chrome's own copy is the file.
    if (!chrome.get(d.guid)) throw failure;
    const { done, saved: copy } = await chromeCopy(tab, chrome, d.guid, ctx, timeoutMs);
    if (copy) return `${copy}; fetching it again failed: ${firstLine(failure.message)}`;
    if (done?.state === 'canceled') throw new Err('download_failed', `${firstLine(failure.message)} Chrome's own download of it was cancelled as well${tab.isolated ? '' : `, by something outside the page. ${who(tab)}`}`);
    if (done?.state === 'completed') throw new Err('download_failed', `${firstLine(failure.message)} Chrome did save the file itself${done.name ? ` as ${done.name}` : ''}, in its download folder.`);
    throw failure;
  } finally { chrome.stop(); tab.fileWaiter = null; }
}

/** Wait for a download Chrome is doing itself and copy the file it saved to where the caller asked for it.
 *  Returns { done: Chrome's last word on it, saved: the result text, or undefined when there is no file }. */
async function chromeCopy(tab, chrome, guid, ctx, timeoutMs) {
  const done = await until(() => (chrome.get(guid)?.state !== 'inProgress' ? chrome.get(guid) : null), Math.max(timeoutMs, 120000));
  const from = done?.state === 'completed' && (done.filePath || guessPath(tab, done.name));
  if (!from || !fs.existsSync(from)) return { done };
  const file = isFolder(ctx.dest, ctx.out) ? freeName(ctx.dest, done.name || path.basename(from)) : ctx.dest;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.copyFileSync(from, file);
  if (tab.isolated) fs.rmSync(from, { force: true });   // Tabharbor's own temp copy
  return { done, saved: `saved ${file} (${mb(fs.statSync(file).size)}) from Chrome's own download of it${tab.isolated ? '' : ` (${from})`}` };
}

/** A blob the page's own security policy forbids script to read (Gemini: connect-src without blob:, so fetch of a
 *  live blob fails) is saved the way the page itself would: a download link is clicked and Chrome writes the file. */
async function blobViaChrome(tab, url, directive, ctx) {
  url = new URL(url, tab.url).href;
  const chrome = await watchDownloads(tab);
  try {
    await tab.evaluate(`(() => { const a = document.createElement('a'); a.href = ${JSON.stringify(url)}; a.download = ${JSON.stringify(isFolder(ctx.dest, ctx.out) ? 'download' : path.basename(ctx.dest))}; a.style.display = 'none'; document.documentElement.append(a); a.click(); a.remove(); })()`);
    const d = await until(() => chrome.find(), 10000);
    const why = `This page's security policy (${directive}) forbids script to read blob: links, so ${url} was handed to Chrome to download`;
    if (!d) throw new Err('download_failed', `${why}, and Chrome started no download for it. The blob is still in the page: draw it to a canvas and return canvas.toDataURL() from eval for an image, or read it with the page's own code.`);
    const { done, saved } = await chromeCopy(tab, chrome, d.guid, ctx, 15000);
    if (!saved) throw new Err('download_failed', `${why}, and that download ended as ${done?.state || 'unfinished'} with no file.`);
    return { text: `${saved}. ${why}.` };
  } finally { chrome.stop(); }
}

/** Move a file the interceptor already saved to where the caller asked for it. */
function place(f, { dest, out }) {
  if (!f.file) throw new Err(f.error.includes('limit') ? 'too_large' : 'download_failed', `${f.url} was not saved: ${f.error}.`);
  const file = isFolder(dest, out) ? freeName(dest, path.basename(f.file)) : dest;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try { fs.renameSync(f.file, file); } catch { fs.copyFileSync(f.file, file); fs.rmSync(f.file, { force: true }); }
  return `saved ${file} (${mb(f.bytes)}, ${f.mime}) from ${new URL(f.url).host}; Tabharbor took it before the browser did, so no download manager or Downloads copy was involved`;
}

/** Downloads Chrome reports browser-wide, kept when they come from this tab's frames or from a window it opened. */
async function watchDownloads(tab) {
  const seen = new Map(), popups = new Set();
  const offs = [
    tab.onBrowser('Browser.downloadWillBegin', (p) => seen.set(p.guid, { guid: p.guid, url: p.url, frameId: p.frameId, name: p.suggestedFilename, state: 'inProgress' })),
    tab.onBrowser('Browser.downloadProgress', (p) => { const d = seen.get(p.guid); if (d) Object.assign(d, { state: p.state, filePath: p.filePath || d.filePath }); }),
    tab.onBrowser('Target.targetCreated', ({ targetInfo: t }) => { if (t.openerId === tab.targetId) popups.add(t.targetId); }),
  ];
  // On the user's Chrome, "default" changes nothing about where or whether files are saved; it only turns the events
  // on. The isolated browser is Tabharbor's own, so there Chrome saves into a temp folder (a headless Chrome would
  // otherwise refuse the download), which gives a copy to fall back on.
  const ctx = await tab.contextId().catch(() => undefined);
  const behavior = tab.isolated ? { behavior: 'allowAndName', downloadPath: path.join(os.tmpdir(), 'tabharbor-downloads') } : { behavior: 'default' };
  await tab.sendBrowser('Browser.setDownloadBehavior', { ...behavior, eventsEnabled: true, ...(ctx && { browserContextId: ctx }) })
    .catch(() => tab.sendBrowser('Browser.setDownloadBehavior', { ...behavior, eventsEnabled: true })).catch(() => {});
  return {
    async find() {
      if (!seen.size) return null;
      const frames = await tab.frameIds().catch(() => new Set());
      return [...seen.values()].find((d) => frames.has(d.frameId) || popups.has(d.frameId)) || null;
    },
    get: (guid) => seen.get(guid),
    stop: () => offs.forEach((off) => off()),
  };
}

/** Where Chrome put a finished download when it did not say: its download folder and the name it suggested. */
function guessPath(tab, name) {
  if (!name) return null;
  const dir = tab.extensions?.downloadDir || path.join(os.homedir(), 'Downloads');
  return path.join(dir, name);
}
const firstLine = (s) => String(s).split('\n')[0];
const who = (tab) => (tab.extensions ? (tab.extensions.downloads.length ? `Extensions in this browser profile that can take downloads: ${tab.extensions.downloads.join(', ')}.` : 'No extension in this browser profile can take downloads.') : '');

async function until(fn, ms) {
  for (const end = Date.now() + ms; ;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(150);
  }
}

/** GET a URL the way the tab would: its cookies for that URL, its user agent, and a referrer no more detailed than a
 *  browser would send. data: URLs are decoded; blob: URLs only exist inside the page, so they are read there. */
async function fetchWithSession(tab, url, cfg, lease, extra = {}) {
  if (url.startsWith('blob:')) return fetchBlob(tab, url, cfg);
  if (url.startsWith('data:')) return fetch(url);
  const ua = await tab.evaluate('navigator.userAgent').catch(() => undefined);
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Err('blocked_url', `download only fetches http(s), data: and blob: URLs, not ${u.protocol}`);
    checkUrl(cfg, url, 'download'); checkScope(lease, url, 'download');
    await rateWait(lease);
    const { cookies } = await tab.send('Network.getCookies', { urls: [url] });
    const headers = { ...(ua && { 'user-agent': ua }), ...(cookies.length && { cookie: cookies.map((c) => `${c.name}=${c.value}`).join('; ') }), ...referrer(tab.url, u), ...headerFor(lease?.header, lease?.allowed, url), ...extra };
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
  // A failed read has two causes that look the same to script ("Failed to fetch"): the link was revoked, or the
  // page's Content-Security-Policy does not let script fetch blob: at all. The policy violation event tells them apart.
  const r = await tab.evaluate(`(async () => {
    let csp = null;
    const seen = (e) => { if (String(e.blockedURI).startsWith('blob')) csp = e.effectiveDirective || e.violatedDirective; };
    document.addEventListener('securitypolicyviolation', seen);
    try {
      const b = await (await fetch(${JSON.stringify(url)})).blob();
      if (b.size > ${cfg.maxDownloadMB * 1048576}) return { tooLarge: b.size };
      const data = await new Promise((ok, no) => { const f = new FileReader(); f.onload = () => ok(f.result); f.onerror = no; f.readAsDataURL(b); });
      return { data, type: b.type };
    } catch (e) { await new Promise((r) => setTimeout(r, 100)); return { failed: String(e.message || e), csp }; }
    finally { document.removeEventListener('securitypolicyviolation', seen); }
  })()`);
  if (r.csp) throw Object.assign(new Err('blob_blocked', `This page's security policy (${r.csp}) forbids script to read blob: links, so ${url} cannot be read in the page.`), { directive: r.csp });
  if (r.failed) throw new Err('download_failed', `The page no longer holds ${url}: it revoked the blob link, or the page that made it is gone (${r.failed}). A blob link only works in the tab and page that created it.`);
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

export const mb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.ceil(n / 1024)} kB`);
const isFolder = (dest, raw) => /[\\/]$/.test(raw) || (fs.existsSync(dest) && fs.statSync(dest).isDirectory());

/** The server's file name (Content-Disposition), else the URL's last segment, made safe for any filesystem. */
export function fileName(cd, url) {
  cd ||= '';
  let name = /filename\*\s*=\s*[^']*''([^;]+)/i.exec(cd)?.[1];
  if (name) { try { name = decodeURIComponent(name); } catch {} }
  name ||= /filename\s*=\s*"?([^";]+)"?/i.exec(cd)?.[1];
  if (!name) { try { name = decodeURIComponent(new URL(url).pathname.split('/').pop()); } catch {} }
  name = path.basename(String(name || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')).replace(/^\.+/, '').slice(0, 150);
  return name || 'download';
}

/** A name in `dir` that does not overwrite anything: "report.docx", else "report (2).docx", … */
export function freeName(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const { name: stem, ext } = path.parse(name);
  for (let i = 1; ; i++) {
    const p = path.join(dir, i === 1 ? name : `${stem} (${i})${ext}`);
    if (!fs.existsSync(p) && !fs.existsSync(`${p}.part`)) return p;
  }
}
