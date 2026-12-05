// Every rewrite of a tab's requests goes through one Fetch-domain handler: the lease's route rules (block / stub), its
// header, and files arriving in the tab. One handler per tab, so two features can never both answer the same paused
// request, and every paused request is answered, so the page never hangs. Rules and header belong to the lease, so
// they cover every tab it opens, including the first page load of a tab opened after they were set.
//
// The header is added here rather than with Network.setExtraHTTPHeaders on purpose: extra headers make a cross-origin
// fetch non-simple, so the page's own API calls turn into CORS preflights that most APIs reject (measured: the OPTIONS
// gets a 403 and the app breaks). Added at the network layer after the page's CORS decision, the header reaches the
// server without changing what the page asked for. Preflights themselves are left alone.
//
// Files: a response to the tab's own page that is a file (an attachment, a PDF, a ZIP…) is taken here, as soon as its
// headers arrive, and written to disk by Tabharbor. Chrome never receives it, so it never starts a download: no
// download manager (IDM's extension takes such files and opens its dialog on the user's screen), no second copy in the
// Downloads folder, and a link that works only once is used once. A file Chrome can show (a PDF, audio, video) is then
// shown in the tab from the saved copy. A local file Chrome can show is left alone: it is no download, and no
// download manager looks at it.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { headerFor } from './policy.js';
import { fileName, freeName, mb, taskDir, viewable } from './download.js';

// What a tab shows as a page. Anything else arriving as the page is a file.
const SHOWN = /^(text\/|application\/(xhtml\+xml|xml|json|javascript|ld\+json|rss\+xml|atom\+xml)$|image\/|multipart\/)/;

export class Interceptor {
  #listening = false;

  constructor(tab, lease) { this.tab = tab; this.lease = lease; }
  static of(tab, lease) { return tab.interceptor ||= new Interceptor(tab, lease); }

  /** Bring every tab of a lease in line with its current rules and header. */
  static applyAll(lease) { return Promise.all([...lease.tabs.values()].map((t) => Interceptor.of(t, lease).apply())); }

  // Requests are paused only where something here may act on them: all of them while route rules exist (they match
  // any URL substring), otherwise only those to the scope's hosts. Responses: only documents, to catch files.
  async apply() {
    const { routes, header, allowed } = this.lease;
    const patterns = routes.length || (header && !allowed?.length) ? [{ urlPattern: '*' }]
      : header ? allowed.map((h) => ({ urlPattern: `*${h.replace(/^\*\./, '')}*` })) : [];
    patterns.push({ urlPattern: '*', resourceType: 'Document', requestStage: 'Response' });
    // A paused request must always be answered, or the tab hangs: a fault in #paused lets it through unchanged.
    if (!this.#listening) {
      this.#listening = true;
      this.tab.on('Fetch.requestPaused', (p) => this.#paused(p).catch(() => this.tab.send('Fetch.continueRequest', { requestId: p.requestId }).catch(() => {})));
    }
    await this.tab.send('Fetch.enable', { patterns });
  }

  async #paused(p) {
    const { requestId, request: req } = p;
    const answer = (method, params = {}) => this.tab.send(method, { requestId, ...params }).catch(() => {});
    if (p.responseStatusCode !== undefined || p.responseErrorReason) {
      const local = req.url.startsWith('file:') && viewable(responseHeader(p, 'content-type'), new URL(req.url).pathname);
      return p.frameId === this.tab.targetId && !local && isFile(p) ? this.#takeFile(p) : answer('Fetch.continueRequest');
    }
    const { routes, header, allowed } = this.lease;
    const hit = routes.find((r) => req.url.includes(r.url));
    if (hit?.block) return answer('Fetch.failRequest', { errorReason: 'BlockedByClient' });
    if (hit) return answer('Fetch.fulfillRequest', { responseCode: hit.status ?? 200, responseHeaders: [{ name: 'content-type', value: hit.contentType }], body: Buffer.from(hit.body ?? '').toString('base64') });
    const add = req.method !== 'OPTIONS' && headerFor(header, allowed, req.url);
    if (!add) return answer('Fetch.continueRequest');
    answer('Fetch.continueRequest', { headers: Object.entries({ ...req.headers, ...add }).map(([name, value]) => ({ name, value: String(value) })) });
  }

  /** Stream the file to the lease's folder, then end the request so the tab stays where it was. Whoever is waiting for
   *  it (navigate, download) is handed it; otherwise the task is told with its next call. */
  async #takeFile(p) {
    const { requestId, request: req } = p, h = (n) => responseHeader(p, n);
    const tab = this.tab, send = (m, params) => tab.send(m, params, 60000);
    let stream;
    try { ({ stream } = await send('Fetch.takeResponseBodyAsStream', { requestId })); }
    catch { return send('Fetch.continueRequest', { requestId }).catch(() => {}); }   // not readable here: the browser has it
    const file = freeName(taskDir(this.lease), withExtension(fileName(h('content-disposition'), req.url), h('content-type')));
    const max = tab.maxDownloadBytes || Infinity;
    let bytes = 0, error = null;
    const fd = fs.openSync(`${file}.part`, 'w', 0o600);
    try {
      for (;;) {
        const r = await send('IO.read', { handle: stream, size: 1 << 20 });
        const chunk = Buffer.from(r.data, r.base64Encoded ? 'base64' : 'utf8');
        bytes += chunk.length;
        if (bytes > max) { error = `it is over the ${mb(max)} limit (maxDownloadMB); nothing was kept`; break; }
        fs.writeSync(fd, chunk);
        if (r.eof) break;
      }
    } catch (e) { error = `reading it failed (${e.message})`; }
    finally { fs.closeSync(fd); send('IO.close', { handle: stream }).catch(() => {}); }
    if (error) fs.rmSync(`${file}.part`, { force: true }); else fs.renameSync(`${file}.part`, file);
    const info = { url: req.url, file: error ? null : file, error, bytes, mime: h('content-type').split(';')[0] || 'unknown type' };
    await send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => {});
    if (tab.fileWaiter) return tab.fileWaiter(info);
    // Nobody asked for it: the page, or the user, opened it. A file Chrome can show is shown, as they expect.
    const shown = info.file && viewable(info.mime, info.file);
    if (shown) tab.send('Page.navigate', { url: pathToFileURL(info.file).href }).catch(() => {});
    tab.onNote?.(info.file ? `${info.url} was a file, not a page: Tabharbor saved it to ${info.file} (${mb(bytes)}, ${info.mime}); the browser never received it.${shown ? ' It is shown in the tab from that copy; read the file itself for the content.' : ''}`
      : `${info.url} was a file, not a page, and was not saved: ${error}.`);
  }
}

/** "getdoc" served as a PDF is saved as getdoc.pdf, so it opens with the right program. */
const EXT = { 'application/pdf': '.pdf', 'application/zip': '.zip', 'application/x-zip-compressed': '.zip', 'application/octet-stream': '',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/msword': '.doc', 'application/vnd.ms-excel': '.xls', 'video/mp4': '.mp4', 'audio/mpeg': '.mp3' };
function withExtension(name, type) {
  if (path.extname(name)) return name;
  return name + (EXT[type.split(';')[0].trim().toLowerCase()] || '');
}

/** A successful response to the page that a tab would not show as a page: an attachment, or a type such as PDF or ZIP. */
const responseHeader = ({ responseHeaders = [] }, n) => responseHeaders.find((x) => x.name.toLowerCase() === n)?.value || '';
function isFile(p) {
  const s = p.responseStatusCode;
  if (!(s >= 200 && s < 300) || s === 204 || s === 205) return false;
  if (/^\s*attachment/i.test(responseHeader(p, 'content-disposition'))) return true;
  const mime = responseHeader(p, 'content-type').split(';')[0].trim().toLowerCase();
  return !!mime && !SHOWN.test(mime);
}
