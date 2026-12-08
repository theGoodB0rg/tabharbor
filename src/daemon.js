// The one long-lived process. It owns the browser connections and all lease state; every agent talks to it over a
// local pipe. Being the only listener on that pipe is what makes it a singleton, so there are no lock files to go stale.
// When its own code changes it hands everything over to a successor at a quiet moment (upgrade.js), so a new version
// is picked up without anyone restarting it and without a task losing its lease or a tab.
import fs from 'node:fs';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { Broker } from './broker.js';
import { TOOL, dispatch } from './tools.js';
import { toWire, Err } from './errors.js';
import { AUDIT_FILE, BIN, HANDOVER_FILE, HOME, LOG_FILE, PIPE, loadConfig } from './config.js';
import { Audit } from './audit.js';
import { Upgrader } from './upgrade.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runDaemon({ selftest = false } = {}) {
  if (selftest) { loadConfig(); process.exit(0); }   // the modules above loaded and the config reads: this code can run
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  try { if (fs.statSync(LOG_FILE).size > 1_000_000) fs.renameSync(LOG_FILE, LOG_FILE + '.old'); } catch {}
  const log = (msg) => { try { fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${msg}\n`); } catch {} };

  const server = net.createServer();
  await listen(server);            // exits the process if another daemon already owns the pipe
  // Before anyone is served, so nothing is written meanwhile: today's masking rules over what is already logged.
  try { const n = Audit.scrubFile(AUDIT_FILE); if (n) log(`audit log: masked secrets in ${n} earlier row(s)`); } catch (e) { log(`audit log scrub failed: ${e.message}`); }
  const broker = new Broker(loadConfig(), log);
  const ready = broker.restore();  // a predecessor's leases and tabs, if it handed over; calls wait for this
  const upgrader = new Upgrader();
  log(`daemon ${process.pid} listening on ${PIPE} (code ${upgrader.running})`);

  let nextConn = 0, stopping = false, handingOver = false;
  const conns = new Map();      // connId -> { pid, ppid, kind, since, last, calls }: who is connected, for doctor
  const sockets = new Set();
  const inflight = new Map();   // request key -> tool name: calls being worked on right now
  const stop = async (why) => {
    if (stopping) return; stopping = true;
    log(`stopping: ${why}`);
    server.close();
    await broker.shutdown().catch((e) => log(`shutdown error: ${e.message}`));
    if (process.platform !== 'win32') fs.rmSync(PIPE, { force: true });
    process.exit(0);
  };

  /** Why a handover now would cost someone something, or null. A call that can be repeated (watch) is no reason. */
  const blocker = () => ([...inflight.values()].some((m) => !TOOL.get(m)?.interruptible) ? 'a call is running' : broker.quiet());

  /** Hand everything to a successor running the code now on disk. Returns why not, or never returns. */
  const handover = async (force = false) => {
    if (handingOver || stopping) return 'a handover or stop is already under way';
    const why = force ? null : blocker();
    if (why) return why;
    const broken = upgrader.check();
    if (broken) { log(`upgrade skipped: the new code does not load: ${broken}`); return `the new code does not load: ${broken}`; }
    handingOver = true;
    broker.interrupt();           // a waiting watch is answered "retry" and repeated on the successor
    for (const end = Date.now() + 5000; inflight.size && Date.now() < end;) await sleep(50);
    const still = !force && (inflight.size ? 'a call is running' : broker.quiet());
    if (still) { handingOver = false; return still; }
    log(`handing over to new code (${upgrader.running} -> ${upgrader.status().onDisk})`);
    fs.writeFileSync(HANDOVER_FILE, JSON.stringify(await broker.handoverState(force)), { mode: 0o600 });
    server.close();
    for (const s of sockets) s.destroy();
    await Promise.race([broker.detachAll(), sleep(5000)]);   // letting go is best effort; leaving is not
    spawn(process.execPath, [BIN, 'daemon'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    log('handed over; exiting');
    process.exit(0);
  };
  let waitingFor = null;   // logged when it changes, not on every tick
  const tick = setInterval(() => {
    if (handingOver || !upgrader.due()) return;
    handover().then((why) => { if (why && why !== waitingFor) log(`upgrade waiting: ${why}`); waitingFor = why; });
  }, 2000);
  tick.unref();

  const admin = {
    status: () => ({ pid: process.pid, uptimeSeconds: Math.round(process.uptime()), ...broker.status(), code: upgrader.status(blocker()),
      clients: [...conns].map(([id, c]) => ({ ...c, leases: [...broker.leases.values()].filter((l) => l.connId === id).map((l) => l.task) })) }),
    // A client says which process it is (so doctor can tie a connection to a session) and its token, so the leases
    // it held before a handover are its again after it reconnects.
    hello: ({ pid, ppid, kind, token }, connId) => {
      Object.assign(conns.get(connId), { pid: Number(pid) || null, ppid: Number(ppid) || null, kind: String(kind || '') });
      if (token) broker.hello(connId, String(token));
      return { ok: true };
    },
    evict: async ({ match }) => ({ evicted: await broker.evict(String(match || '')) }),
    stop: ({ force }) => {
      // Stopping would close other tasks' tabs, so it is refused while any task is active unless forced.
      if (broker.leases.size && !force) throw new Err('busy', `${broker.leases.size} task(s) are still using the browser. Wait for them, or stop with --force to close their tabs.`);
      setImmediate(() => stop('requested'));
      return { stopping: true };
    },
    // Restart onto the code on disk now (it need not have changed), keeping every lease and tab. Refused while that
    // would cost a task something, unless forced: then settings that live in a tab's session are lost.
    upgrade: ({ force }) => {
      const why = force ? null : blocker();
      if (why) throw new Err('busy', `Not now: ${why}. It happens by itself once that is over, or repeat with --force.`);
      setImmediate(() => handover(!!force).then((w) => w && log(`upgrade not done: ${w}`)));
      return { upgrading: true };
    },
  };

  server.on('connection', (sock) => {
    const connId = ++nextConn;
    conns.set(connId, { since: Date.now(), last: null, calls: 0 });
    sockets.add(sock);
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
      const reply = (res) => { if (!sock.destroyed) sock.write(JSON.stringify({ id: req.id, ...res }) + '\n'); };
      // During a handover nothing new starts here: the client repeats the call on the successor.
      if (handingOver) return reply({ error: { code: 'retry', message: 'Tabharbor is restarting to load new code; repeat the call.' } });
      await ready;
      const key = `${connId}:${req.id}`;
      if (!admin[req.method]) { const c = conns.get(connId); if (c) { c.last = Date.now(); c.calls++; } inflight.set(key, req.method); }
      try { reply({ result: admin[req.method] ? await admin[req.method](req.params || {}, connId) : await dispatch(broker, connId, req.method, req.params) }); }
      catch (e) { if (!e.code) log(`internal error in ${req.method}: ${e.stack}`); reply({ error: toWire(e) }); }
      finally { inflight.delete(key); }
    };
    sock.on('error', () => {});
    sock.on('close', () => { sockets.delete(sock); conns.delete(connId); if (!handingOver) broker.clientGone(connId); });
  });

  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('uncaughtException', (e) => log(`uncaughtException: ${e.stack}`));
  process.on('unhandledRejection', (e) => log(`unhandledRejection: ${e?.stack || e}`));
}

function listen(server) {
  return new Promise((resolve) => {
    const deadline = Date.now() + 10000;
    const attempt = () => {
      server.once('error', (e) => {
        if (e.code !== 'EADDRINUSE') { console.error(e.message); process.exit(1); }
        // Someone holds the pipe. If it answers, a daemon is already running and this one is redundant.
        const probe = net.connect(PIPE);
        probe.once('connect', () => { probe.destroy(); process.exit(0); });
        probe.once('error', () => {
          // Nobody answers: a daemon that died left its socket file, or one handing over is still letting go of the
          // pipe. Try again for a few seconds rather than leave its successor unstarted.
          if (Date.now() > deadline) process.exit(1);
          if (process.platform !== 'win32') fs.rmSync(PIPE, { force: true });
          setTimeout(attempt, 200);
        });
      });
      server.listen(PIPE, () => { if (process.platform !== 'win32') fs.chmodSync(PIPE, 0o600); resolve(); });
    };
    attempt();
  });
}
