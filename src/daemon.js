// The one long-lived process. It owns the browser connections and all lease state; every agent talks to it over a
// local pipe. Being the only listener on that pipe is what makes it a singleton, so there are no lock files to go stale.
import fs from 'node:fs';
import net from 'node:net';
import { Broker } from './broker.js';
import { dispatch } from './tools.js';
import { toWire, Err } from './errors.js';
import { AUDIT_FILE, HOME, LOG_FILE, PIPE, loadConfig } from './config.js';
import { Audit } from './audit.js';

export async function runDaemon() {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  try { if (fs.statSync(LOG_FILE).size > 1_000_000) fs.renameSync(LOG_FILE, LOG_FILE + '.old'); } catch {}
  const log = (msg) => { try { fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${msg}\n`); } catch {} };

  const server = net.createServer();
  await listen(server);            // exits the process if another daemon already owns the pipe
  // Before anyone is served, so nothing is written meanwhile: today's masking rules over what is already logged.
  try { const n = Audit.scrubFile(AUDIT_FILE); if (n) log(`audit log: masked secrets in ${n} earlier row(s)`); } catch (e) { log(`audit log scrub failed: ${e.message}`); }
  const broker = new Broker(loadConfig(), log);
  log(`daemon ${process.pid} listening on ${PIPE}`);

  let nextConn = 0, stopping = false;
  const conns = new Map();   // connId -> { pid, ppid, kind, since, last, calls }: who is connected, for doctor
  const stop = async (why) => {
    if (stopping) return; stopping = true;
    log(`stopping: ${why}`);
    server.close();
    await broker.shutdown().catch((e) => log(`shutdown error: ${e.message}`));
    if (process.platform !== 'win32') fs.rmSync(PIPE, { force: true });
    process.exit(0);
  };

  const admin = {
    status: () => ({ pid: process.pid, uptimeSeconds: Math.round(process.uptime()), ...broker.status(),
      clients: [...conns].map(([id, c]) => ({ ...c, leases: [...broker.leases.values()].filter((l) => l.connId === id).map((l) => l.task) })) }),
    // An MCP helper says which process it is, so doctor can tie a connection to a process and its parent session.
    hello: ({ pid, ppid, kind }, connId) => { Object.assign(conns.get(connId), { pid: Number(pid) || null, ppid: Number(ppid) || null, kind: String(kind || '') }); return { ok: true }; },
    evict: async ({ match }) => ({ evicted: await broker.evict(String(match || '')) }),
    stop: ({ force }) => {
      // Stopping would close other tasks' tabs, so it is refused while any task is active unless forced.
      if (broker.leases.size && !force) throw new Err('busy', `${broker.leases.size} task(s) are still using the browser. Wait for them, or stop with --force to close their tabs.`);
      setImmediate(() => stop('requested'));
      return { stopping: true };
    },
  };

  server.on('connection', (sock) => {
    const connId = ++nextConn;
    conns.set(connId, { since: Date.now(), last: null, calls: 0 });
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      for (let i; (i = buf.indexOf('\n')) >= 0;) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (line.trim()) handle(line);
      }
    });
    const handle = async (line) => {
      let req; try { req = JSON.parse(line); } catch { return; }
      let res;
      if (!admin[req.method]) { const c = conns.get(connId); c.last = Date.now(); c.calls++; }
      try { res = { id: req.id, result: admin[req.method] ? await admin[req.method](req.params || {}, connId) : await dispatch(broker, connId, req.method, req.params) }; }
      catch (e) { if (!e.code) log(`internal error in ${req.method}: ${e.stack}`); res = { id: req.id, error: toWire(e) }; }
      if (!sock.destroyed) sock.write(JSON.stringify(res) + '\n');
    };
    sock.on('error', () => {});
    sock.on('close', () => { conns.delete(connId); broker.clientGone(connId); });
  });

  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('uncaughtException', (e) => log(`uncaughtException: ${e.stack}`));
  process.on('unhandledRejection', (e) => log(`unhandledRejection: ${e?.stack || e}`));
}

function listen(server) {
  return new Promise((resolve) => {
    const attempt = (retried) => {
      server.once('error', (e) => {
        if (e.code !== 'EADDRINUSE') { console.error(e.message); process.exit(1); }
        // Someone holds the pipe. If it answers, a daemon is already running and this one is redundant.
        const probe = net.connect(PIPE);
        probe.once('connect', () => { probe.destroy(); process.exit(0); });
        probe.once('error', () => {
          if (retried || process.platform === 'win32') process.exit(1);
          fs.rmSync(PIPE, { force: true });      // a socket file left by a daemon that died
          attempt(true);
        });
      });
      server.listen(PIPE, () => { if (process.platform !== 'win32') fs.chmodSync(PIPE, 0o600); resolve(); });
    };
    attempt(false);
  });
}
