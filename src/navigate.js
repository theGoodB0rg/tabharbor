// Taking a tab to another page, and saying truthfully where it ended up: on the page, on a file that was saved instead,
// or nowhere because something stopped the load.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Err } from './errors.js';
import { current, pause } from './call.js';
import { FILE_URL, save, taskDir, viewable } from './download.js';
import { normalizeUrl } from './policy.js';
import { drawn, loaded } from './settle.js';
import { sleep } from './util.js';

/** What navigate and tab_open do with an address: a file is fetched and saved, anything else is loaded in the tab. */
export const goTo = async (tab, url, cfg, lease) => (await saveIfFile(tab, url, cfg, lease)) ?? navigate(tab, url);

/** Load a URL and wait until the page is ready to be read. */
export async function navigate(tab, url) {
  url = normalizeUrl(url);
  const before = tab.url, mark = tab.dev.mark();
  const ready = loaded(tab);
  let caught = null;
  const c = current(); if (c) c.acted = true;
  tab.fileWaiter = (f) => { caught = f; };   // the URL may be a file, which the interceptor takes (intercept.js)
  let r;
  try { r = await tab.send('Page.navigate', { url }); } finally { tab.fileWaiter = null; }
  if (caught) {
    ready.cancel();
    if (!caught.file) throw new Err('not_shown', `${url} is a file (${caught.mime}), not a page, and was not saved: ${caught.error}. The tab is still on ${before}.`);
    const head = `${url} is a file (${caught.mime}, ${Math.max(1, Math.ceil(caught.bytes / 1024))} kB), not a page. Tabharbor saved it to ${caught.file}.`;
    const shown = viewable(caught.mime, caught.file);
    return shown ? `${head} ${await showSaved(tab, caught.file, shown, before)}` : `${head} Read it from there. The tab is still on ${before}.`;
  }
  if (r.errorText === 'net::ERR_BLOCKED_BY_CLIENT') {
    ready.cancel();
    throw httpsFirst(tab, mark) || new Err('navigation_blocked', `${url} was blocked inside the browser before it loaded (net::ERR_BLOCKED_BY_CLIENT). ${who(tab, 'blocking')} The tab is still on ${before}.`);
  }
  if (r.errorText && r.errorText !== 'net::ERR_ABORTED') { ready.cancel(); throw new Err('navigation_failed', `${url}: ${r.errorText}`); }
  // Aborted: the response never became a page. Chrome turned it into a download, or something outside the page
  // (a download manager's extension, an ad blocker) took it. No load event will come, so this is not waited out.
  if (r.errorText) { ready.cancel(); await notShown(tab, url, before, mark); }
  const shown = await arrived(tab, ready);
  // The address loaded and then sent the tab on to one that did not (a redirect): Chrome's error page is not a result.
  if (tab.url.startsWith('chrome-error:')) {
    const f = tab.dev.documentFailure(mark);
    throw httpsFirst(tab, mark) || new Err('navigation_failed', `${url} did not load${f ? `: ${f.url === url ? '' : `it led to ${f.url}, which failed with `}${f.error}` : ''}. The tab shows Chrome's error page.`);
  }
  return shown;
}

/** The error for a load that Chrome's "https first" stopped, or null if that is not what happened. */
function httpsFirst(tab, mark) {
  const h = tab.dev.httpsFirst(mark);
  return h && new Err('navigation_blocked', `${h.http} was not loaded: this Chrome asks for the https address first (its "Always use secure connections" setting), ${h.https} does not work, and Chrome put its "connection is not secure" warning in the page's place. No extension did this. `
    + `Plain http pages load in the isolated browser: acquire with browser "isolated" and open it there. In this Chrome it loads only after the user opens it themselves and presses "Continue to site". The tab is on Chrome's warning page.`);
}

/** Explain a navigation that ended without a page, from what the tab saw: a download, or a stopped response. */
async function notShown(tab, url, before, mark) {
  await pause(700);   // Chrome announces a download a moment after it aborts the navigation
  await tab.refreshInfo();
  if (tab.url !== before && tab.url !== 'about:blank') return;   // something else committed after all
  const dl = tab.dev.downloadSince(mark);
  const file = tab.dev.responseFor(url, mark);
  // A download manager in the browser (IDM) takes a file by answering the tab with an empty 204 in the server's place,
  // so a 204 is not put down to the server. It is not fetched again to tell: the URL may be an action, not a file.
  if (file?.status === 204 || file?.status === 205) {
    const takers = tab.extensions?.downloads?.length ? ` A download manager in this browser answers that way when it takes a file (extensions here that can take downloads: ${tab.extensions.downloads.join(', ')}).` : '';
    throw new Err('not_shown', `${url} came back to the tab as ${file.status} (no content), so the tab did not change; it is still on ${before}.${takers} If ${url} is a file, call download with that url: download fetches it directly, not through the browser.`);
  }
  const what = file?.mime ? `${url} is a file (${file.mime}${file.size ? `, ${Math.ceil(file.size / 1024)} kB` : ''}), not a page` : `${url} did not become a page`;
  const where = `The tab is still on ${before}. To save the file, call download with url "${url}" and a path.`;
  if (dl?.guid) throw new Err('not_shown', `${what}: Chrome started downloading it instead of showing it. ${where}`);
  throw new Err('not_shown', `${what}: its load was stopped before the tab showed it, and Chrome started no download, so something outside the page took it. ${who(tab, 'downloads')} ${where}`);
}

/** Which extensions in this profile could have done it, as a definite list (or that there are none). */
function who(tab, kind) {
  const names = tab.extensions?.[kind];
  if (!names) return '';
  const can = kind === 'downloads' ? 'take downloads' : 'block requests';
  return names.length ? `Extensions in this browser profile that can ${can}: ${names.join(', ')}.` : `No extension in this browser profile can ${can}.`;
}

/** Go back (-1) or forward (1) in the tab's history. */
export async function history(tab, delta) {
  const h = await tab.send('Page.getNavigationHistory');
  const entry = h.entries[h.currentIndex + delta];
  if (!entry) throw new Err('no_history', delta < 0 ? 'Nothing to go back to.' : 'Nothing to go forward to.');
  // A page restored from the back/forward cache navigates without firing a load event.
  const navigated = tab.once('Page.frameNavigated', 10000), load = tab.once('Page.loadEventFired', 10000);
  await tab.send('Page.navigateToHistoryEntry', { entryId: entry.id });
  await navigated;
  return arrived(tab, Promise.race([load, sleep(1500).then(() => true)]));
}

export async function reload(tab) {
  const ready = loaded(tab);
  await tab.send('Page.reload');
  return arrived(tab, ready);
}

async function arrived(tab, ready) {
  const done = await ready;
  if (done) await drawn(tab);
  tab.refs.reset();
  await tab.refreshInfo();
  return `${tab.title || '(untitled)'}\n${tab.url}${done ? '' : `\n(still loading after ${Math.round(tab.loadWaitMs / 1000)}s; wait for the text or selector you need before reading it)`}`;
}

/** Show a saved file in the tab, and say so in the words an agent needs: where the file is, and how to read it. */
async function showSaved(tab, file, mime, before) {
  await navigate(tab, pathToFileURL(file).href);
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

/** A link to a file is fetched rather than clicked, for the same reason navigate does (see saveIfFile). */
export async function clickFile(tab, target, cfg, lease) {
  const href = await tab.onElement(target, 'const a = this.closest("a[href]"); return a && !/^javascript:/i.test(a.getAttribute("href")) ? a.href : null;');
  const saved = href && await saveIfFile(tab, href, cfg, lease);
  return saved && `clicked ${target}: it links to a file. ${saved}`;
}
