// One browser-level CDP websocket with flat sessions. No dependencies: uses Node's built-in WebSocket.
// This is the only file that speaks the wire protocol.
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { Err } from './errors.js';

const LATE_MS = 10 * 60000;   // how long a timed-out command's answer is still watched for

export class Cdp extends EventEmitter {
  #ws; #nextId = 0; #pending = new Map(); #late = new Map(); #closed = false;
  defaultTimeoutMs = 30000;

  /** @param {string} wsUrl browser-level endpoint (ws://host:port/devtools/browser[/uuid]) */
  static async connect(wsUrl, timeoutMs = 60000) { return new Cdp(await openSocket(wsUrl, timeoutMs)); }

  constructor(ws) {
    super();
    this.setMaxListeners(0);
    this.#ws = ws;
    ws.onmessage = (m) => this.#onMessage(m.data);
    ws.onclose = () => this.#onClose();
    ws.onerror = () => {};
  }

  get closed() { return this.#closed; }

  /** Send a command. `sessionId` scopes it to one attached target. A command that times out may still be carried
   *  out: the page was only slow to answer. If its answer does arrive later, a 'late' event says so (params
   *  { method, ms, error }, sessionId), so whoever reported "outcome unknown" can tell the agent what happened. */
  send(method, params = {}, sessionId, timeoutMs = this.defaultTimeoutMs) {
    if (this.#closed) return Promise.reject(new Err('browser_disconnected', 'The browser connection is closed.'));
    const id = ++this.#nextId, started = Date.now();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        this.#late.set(id, { method, sessionId, started });
        setTimeout(() => this.#late.delete(id), LATE_MS).unref?.();
        reject(Object.assign(new Err('timeout', `${method} did not answer within ${timeoutMs}ms`), { method, ms: timeoutMs }));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer, method, sessionId });
      this.#ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }

  /** keep: a keeper (keeper.js) holds on to the browser connection for the next daemon; otherwise it lets go too. */
  close(keep = false) { try { if (!keep) this.#ws.release?.(); this.#ws.close(); } catch {} this.#onClose(); }

  #onMessage(data) {
    let msg; try { msg = JSON.parse(data); } catch { return; }
    if (msg.id !== undefined) {
      const p = this.#pending.get(msg.id);
      if (!p) {
        const l = this.#late.get(msg.id);
        if (l) { this.#late.delete(msg.id); this.emit('late', { method: l.method, ms: Date.now() - l.started, error: msg.error?.message }, l.sessionId); }
        return;
      }
      this.#pending.delete(msg.id); clearTimeout(p.timer);
      if (msg.error) p.reject(new Err('cdp_error', `${p.method}: ${msg.error.message}`));
      else p.resolve(msg.result);
      return;
    }
    // Events: emitted as (params, sessionId) under the method name; session-scoped listeners filter on sessionId.
    if (msg.method === 'Target.detachedFromTarget') this.#failSession(msg.params.sessionId);
    this.emit(msg.method, msg.params, msg.sessionId);
  }

  // Commands in flight on a session whose target just went away would otherwise wait out their full timeout.
  #failSession(sessionId) {
    for (const [id, p] of this.#pending) {
      if (p.sessionId !== sessionId) continue;
      this.#pending.delete(id); clearTimeout(p.timer);
      p.reject(new Err('tab_gone', `The tab was closed while ${p.method} was running.`));
    }
  }

  #onClose() {
    if (this.#closed) return;
    this.#closed = true;
    for (const p of this.#pending.values()) { clearTimeout(p.timer); p.reject(new Err('browser_disconnected', 'The browser connection closed.')); }
    this.#pending.clear(); this.#late.clear();
    this.emit('close');
  }
}

/** A raw websocket to a browser endpoint, open. Chrome's opt-in debugging mode holds a new connection open,
 *  unanswered, until the human clicks "Allow" in its prompt. A refusal is instant; anything slow means the prompt is
 *  (or was) waiting on screen. */
export function openSocket(wsUrl, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const ws = new WebSocket(wsUrl);
    const fail = async () => {
      clearTimeout(timer);
      const quick = Date.now() - started <= 1500 && await refusal(wsUrl);
      reject(Date.now() - started > 1500
        ? new Err('allow_pending', `Chrome is waiting for its "Allow remote debugging?" prompt to be answered (waited ${Math.round((Date.now() - started) / 1000)}s). Click Allow in the Chrome window, then retry. Chrome asks whenever Tabharbor opens a new connection to it: after Chrome restarts, or after Tabharbor was stopped.`)
        : new Err('browser_unreachable', `${quick || `Nothing answers at ${wsUrl}`}. Ask the user to open chrome://inspect/#remote-debugging in that Chrome, check that "Allow remote debugging for this browser instance" is on, and answer the prompt Chrome shows; then retry.`));
    };
    const timer = setTimeout(() => { fail(); try { ws.close(); } catch {} }, timeoutMs);
    ws.onopen = () => { clearTimeout(timer); ws.onerror = null; resolve(ws); };
    ws.onerror = fail;
  });
}

/** What Chrome says when it turns a debugging connection away at once (a websocket reports only that it failed), or
 *  null if nothing answers there. */
function refusal(wsUrl) {
  return new Promise((resolve) => {
    const u = new URL(wsUrl);
    const req = http.get({ host: u.hostname, port: u.port, path: u.pathname, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGFiaGFyYm9yLWNoZWNrIQ==' } });
    const done = (v) => { clearTimeout(timer); req.destroy(); resolve(v); };
    const timer = setTimeout(() => done(null), 1000);
    req.once('response', (r) => done(`Chrome refused the debugging connection (HTTP ${r.statusCode} ${r.statusMessage})`));
    req.once('upgrade', () => done('Chrome refused the debugging connection once, and accepts it now'));
    req.on('error', () => done(null));
  });
}
