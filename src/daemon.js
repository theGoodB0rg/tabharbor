// The one long-lived process. It owns the browser connections and all lease state; every agent talks to it over a
// local pipe. Being the only listener on that pipe is what makes it a singleton, so there are no lock files to go stale.
// When its own code changes it hands everything over to a successor at a quiet moment (upgrade.js), so a new version
// is picked up without anyone restarting it and without a task losing its lease or a tab.
import fs from 'node:fs';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { Broker } from './broker.js';
import { TOOL } from './tools.js';
import { dispatch } from './dispatch.js';
import { Call } from './call.js';
import { toWire, Err } from './errors.js';
import { AUDIT_FILE, BIN, HANDOVER_FILE, HOME, LOG_FILE, PIPE, loadConfig } from './config.js';
import { Audit } from './audit.js';
import { Upgrader } from './upgrade.js';
import { listen } from './pipe.js';
import { onLines, sleep } from './util.js';

const LINGER_MS = 300;

export async function runDaemon({ selftest = false } = {}) {
  if (selftest) { loadConfig(); process.exit(0); }   // the modules above loaded and the config reads: this code can run
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  try { if (fs.statSync(LOG_FILE).size > 1_000_000) fs.renameSync(LOG_FILE, LOG_FILE + '.old'); } catch {}
  const log = (msg) => { try { fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${msg}\n`); } catch {} };

  const server = net.createServer();
  await listen(server, PIPE);      // exits the process if another daemon already owns the pipe
  // Before anyone is served, so nothing is written meanwhile: today's masking rules over what is already logged.
  try { const n = Audit.scrubFile(AUDIT_FILE); if (n) log(`audit log: masked secrets in ${n} earlier row(s)`); } catch (e) { log(`audit log scrub failed: ${e.message}`); }
  const broker = new Broker(loadConfig(), log);
  const ready = broker.restore();  // a predecessor's leases and tabs, if it handed over; calls wait for this
  const upgrader = new Upgrader();
  log(`daemon ${process.pid} listening on ${PIPE} (code ${upgrader.running})`);

  let nextConn = 0, stopping = false, checking = false, handingOver = false;
  const conns = new Map();      // connId -> { pid, ppid, kind, since, last, calls }: who is connected, for doctor
  const sockets = new Set();
  const inflight = new Map();   // "connId:request id" -> { name, call }: calls being worked on right now
  const stop = async (why) => {
    if (stopping) return; stopping = true;
    log(`stopping: ${why}`);
    server.close();
    await broker.shutdown().catch((e) => log(`shutdown error: ${e.message}`));
    if (process.platform !== 'win32') fs.rmSync(PIPE, { force: true });
    process.exit(0);
  };

  /** Why a handover now would cost someone something, or null. A call that can be repeated (watch) is no reason. */
  const blocker = () => ([...inflight.values()].some((c) => !TOOL.get(c.name)?.interruptible) ? 'a call is running' : broker.quiet());

  /** Hand everything to a successor running the code now on disk. Returns why not, or never returns. */
  const handover = async (force = false) => {
    if (checking || handingOver || stopping) return 'a handover or stop is already under way';
    const why = force ? null : blocker();
    if (why) return why;
    // Everyone is still served while the new code is tried, so whether this is a quiet moment is asked again after it.
    checking = true;
    const broken = await upgrader.check().finally(() => { checking = false; });
    if (broken) { log(`upgrade skipped: the new code does not load: ${broken}`); return `the new code does not load: ${broken}`; }
    const since = force ? null : blocker();
    if (since || stopping) return since || 'stopping';
    handingOver = true;           // from here on every new call is answered "retry"
    broker.interrupt();           // a waiting watch is answered "retry" and repeated on the successor
    for (const end = Date.now() + 5000; inflight.size && Date.now() < end;) await sleep(50);
    const still = !force && (inflight.size ? 'a call is running' : broker.quiet());
    if (still) { handingOver = false; return still; }
    log(`handing over to new code (${upgrader.running} -> ${upgrader.status().onDisk})`);
    fs.writeFileSync(HANDOVER_FILE, JSON.stringify(await broker.handoverState(force)), { mode: 0o600 });
    server.close();
    await Promise.race([broker.detachAll(), sleep(5000)]);   // letting go is best effort; leaving is not
    spawn(process.execPath, [BIN, 'daemon'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    // The successor listens once this process has let go of the pipe. Until then every call that still arrives here is
    // answered "retry", so a busy client leaves by itself knowing that its call was not begun. Then the idle ones are
    // told to go. (Hanging up at once lost a call of every busy client whose helper is older than this rule.)
    await sleep(LINGER_MS);
    await Promise.race([Promise.all([...sockets].map((s) => new Promise((r) => { s.once('close', r); s.end(); }))), sleep(200)]);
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
    // acks: it understands { started: true }, sent when a call that must not run twice begins.
    hello: ({ pid, ppid, kind, token, acks }, connId) => {
      const c = conns.get(connId);
      if (c) Object.assign(c, { pid: Number(pid) || null, ppid: Number(ppid) || null, kind: String(kind || ''), acks: !!acks });
      const leases = c && token ? broker.hello(connId, String(token), Number(pid) || null) : 0;
      return { ok: true, acks: true, leases };
    },
    cancel: ({ id }, connId) => { inflight.get(`${connId}:${id}`)?.call.cancel('The agent gave this call up'); return { ok: true }; },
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
    const handle = async (line) => {
      let req; try { req = JSON.parse(line); } catch { return; }
      const reply = (res) => { if (sock.writable) sock.write(JSON.stringify({ id: req.id, ...res }) + '\n'); };
      // During a handover nothing new starts here: the client repeats the call on the successor.
      if (handingOver) return reply({ error: { code: 'retry', message: 'Tabharbor is restarting to load new code; repeat the call.' } });
      const key = `${connId}:${req.id}`, own = admin[req.method], call = new Call(), c = conns.get(connId);
      if (!own) { if (c) { c.last = Date.now(); c.calls++; } inflight.set(key, { name: req.method, call }); }
      if (c?.acks && !TOOL.get(req.method)?.repeat) call.onbegin = () => reply({ started: true });
      try { await ready; reply({ result: own ? await own(req.params || {}, connId) : await dispatch(broker, connId, req.method, req.params, call) }); }
      catch (e) { if (!e.code) log(`internal error in ${req.method}: ${e.stack}`); reply({ error: toWire(e) }); }
      finally { inflight.delete(key); }
    };
    onLines(sock, handle);
    sock.on('error', () => {});
    sock.on('close', () => {
      sockets.delete(sock); conns.delete(connId);
      for (const [key, c] of inflight) if (key.startsWith(`${connId}:`)) c.call.cancel('The client that asked for it is gone');
      if (!handingOver) broker.clientGone(connId);
    });
  });

  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('uncaughtException', (e) => log(`uncaughtException: ${e.stack}`));
  process.on('unhandledRejection', (e) => log(`unhandledRejection: ${e?.stack || e}`));
}
