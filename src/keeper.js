// Keeps the connection to each shared browser open across daemon restarts. Chrome's opt-in remote debugging asks the
// user "Allow remote debugging?" for every new connection, so a daemon that reconnected after each upgrade made the
// user click Allow again and stalled every agent until they did. This small process owns the websocket to each
// browser and relays it, line by line, to the daemon over a local pipe; the next daemon gets the same connection.
// When a daemon goes, what it set up on the connection goes with it, as if the connection had closed: its tab
// sessions are detached and target discovery is turned off. A running keeper is not upgraded: its code changes
// rarely, and a new one starts when this one exits (tabharbor stop, Chrome closing, or a minute with no daemon).
import fs from 'node:fs';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { Cdp, openSocket } from './cdp.js';
import { Err, toWire } from './errors.js';
import { BIN, KEEPER_PIPE, LOG_FILE } from './config.js';
import { listen } from './pipe.js';

const GRACE_MS = 60000;   // how long a connection no daemon uses is kept for the next one
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Split a stream into lines (CDP messages are JSON, which never holds a raw newline). */
function lines(sock, onLine) {
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (chunk) => {
    buf += chunk;
    for (let i; (i = buf.indexOf('\n')) >= 0;) { const line = buf.slice(0, i); buf = buf.slice(i + 1); onLine(line); }
  });
}

// ---- the daemon's side ----------------------------------------------------------------------------------------

/** A Cdp to `wsUrl` through the keeper, started if it is not running. cdp.keeper = { pid, opens }: opens counts
 *  the connections the keeper opened to this browser, so 1 means every daemon since has reused the first one. */
export async function connectViaKeeper(wsUrl, timeoutMs = 65000) {
  const sock = await reach();
  const queue = [];
  const ws = { onmessage: null, onclose: null, onerror: null,
    send: (s) => sock.write(s + '\n'), release: () => sock.write('{"keeper":"release"}\n'), close: () => sock.end() };
  const reply = await new Promise((resolve, reject) => {
    let first = true;
    const timer = setTimeout(() => { sock.destroy(); reject(new Err('browser_unreachable', `The connection keeper did not open ${wsUrl} within ${timeoutMs / 1000}s.`)); }, timeoutMs);
    lines(sock, (line) => {
      if (!first) return ws.onmessage ? ws.onmessage({ data: line }) : queue.push(line);
      first = false; clearTimeout(timer);
      const r = JSON.parse(line);
      if (r.error) { sock.destroy(); reject(new Err(r.error.code, r.error.message)); } else resolve(r);
    });
    sock.on('error', () => {});
    sock.on('close', () => { clearTimeout(timer); if (first) reject(new Err('browser_unreachable', 'The connection keeper hung up.')); ws.onclose?.(); });
    sock.write(JSON.stringify({ open: wsUrl }) + '\n');
  });
  const cdp = new Cdp(ws);
  for (const line of queue.splice(0)) ws.onmessage({ data: line });
  cdp.keeper = { pid: reply.pid, opens: reply.opens };
  return cdp;
}

function reach() {
  const attempt = () => new Promise((resolve, reject) => { const s = net.connect(KEEPER_PIPE); s.once('connect', () => resolve(s)); s.once('error', reject); });
  return attempt().catch(async () => {
    spawn(process.execPath, [BIN, 'keeper'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    for (const end = Date.now() + 5000; ;) {
      await sleep(100);
      try { return await attempt(); } catch (e) { if (Date.now() > end) throw new Err('keeper_unavailable', `The connection keeper did not start: ${e.message}`); }
    }
  });
}

// ---- the keeper process -----------------------------------------------------------------------------------------

export async function runKeeper() {
  const log = (m) => { try { fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} keeper ${process.pid}: ${m}\n`); } catch {} };
  const server = net.createServer();
  await listen(server, KEEPER_PIPE);
  log('started');
  const conns = new Map();     // wsUrl -> { ready, ws, clients: Set, timer }
  const opens = new Map();     // wsUrl -> connections opened to it in this keeper's life
  const pending = new Map();   // keeper's command id -> { client, id, method }: ids are renumbered so two daemons never mix
  let nextId = 0, clients = 0;
  const toChrome = (conn, method, params) => conn.ws?.send(JSON.stringify({ id: ++nextId, method, params }));

  const exitIfUnused = () => { if (!conns.size && !clients) { log('nothing to keep; exiting'); process.exit(0); } };
  const drop = (conn, why) => {
    if (conns.get(conn.url) !== conn) return;
    conns.delete(conn.url); clearTimeout(conn.timer);
    log(`closed ${conn.url}: ${why}`);
    for (const c of conn.clients) c.sock.destroy();
    try { conn.ws?.close(); } catch {}
    exitIfUnused();
  };
  const idle = (conn) => { if (!conn.clients.size) conn.timer = setTimeout(() => drop(conn, 'no daemon used it for a minute'), GRACE_MS); };

  const open = (url) => {
    let conn = conns.get(url);
    if (conn) return conn;
    conn = { url, clients: new Set() };
    conn.ready = openSocket(url).then((ws) => {
      conn.ws = ws;
      opens.set(url, (opens.get(url) || 0) + 1);
      log(`opened ${url}`);
      ws.onclose = () => drop(conn, 'the browser closed it');
      ws.onmessage = ({ data }) => {
        const msg = JSON.parse(data);
        if (msg.id === undefined) {
          if (msg.method === 'Target.detachedFromTarget') for (const c of conn.clients) c.sessions.delete(msg.params.sessionId);
          for (const c of conn.clients) c.write(data);
          return;
        }
        const p = pending.get(msg.id);
        if (!p) return;   // the keeper's own command, or one whose daemon has gone
        pending.delete(msg.id);
        if (p.method === 'Target.attachToTarget' && msg.result?.sessionId) p.client.sessions.add(msg.result.sessionId);
        if (!p.client.gone) { msg.id = p.id; p.client.write(JSON.stringify(msg)); }
      };
    });
    conn.ready.catch(() => { if (conns.get(url) === conn) conns.delete(url); });
    conns.set(url, conn);
    return conn;
  };

  const leave = (client) => {
    client.gone = true; clients--;
    const conn = client.conn;
    if (conn && conns.get(conn.url) === conn && conn.clients.delete(client)) {
      // What this daemon set up goes with it, as it would if its own connection had closed.
      for (const sessionId of client.sessions) toChrome(conn, 'Target.detachFromTarget', { sessionId });
      if (!conn.clients.size) {
        if (client.release) return drop(conn, 'the daemon let go of it');
        toChrome(conn, 'Target.setDiscoverTargets', { discover: false });
        idle(conn);
      }
    }
    exitIfUnused();
  };

  server.on('connection', (sock) => {
    clients++;
    const client = { sock, conn: null, sessions: new Set(), gone: false, release: false, write: (s) => { if (!sock.destroyed) sock.write(s + '\n'); } };
    lines(sock, async (line) => {
      if (client.conn) {
        if (line === '{"keeper":"release"}') { client.release = true; return; }
        if (!client.conn.ws) return;   // a daemon sends nothing before it is answered
        const msg = JSON.parse(line);
        pending.set(++nextId, { client, id: msg.id, method: msg.method });
        msg.id = nextId;
        return client.conn.ws.send(JSON.stringify(msg));
      }
      const conn = open(JSON.parse(line).open);
      client.conn = conn;   // set at once, so a line arriving meanwhile is not taken for another open
      try { await conn.ready; } catch (e) { client.conn = null; client.write(JSON.stringify({ error: toWire(e) })); return sock.end(); }
      if (client.gone) return conns.get(conn.url) === conn && idle(conn);
      clearTimeout(conn.timer);
      conn.clients.add(client);
      client.write(JSON.stringify({ ok: true, pid: process.pid, opens: opens.get(conn.url) }));
    });
    sock.on('error', () => {});
    sock.on('close', () => leave(client));
  });
  // Started for a daemon that is about to connect; if it never does, there is nothing to keep.
  setTimeout(exitIfUnused, 10000);
  process.on('uncaughtException', (e) => log(`uncaughtException: ${e.stack}`));
}
