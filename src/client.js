// Connection to the daemon, starting it on demand. Used by both the CLI and the MCP server.
//
// The daemon restarts onto new code by itself (upgrade.js), and a connection can be lost at any moment. A call is then
// repeated only when that is certain to be safe: the daemon answered "retry", or had not begun the call (it says when it
// begins one that must not run twice). A call that had begun is reported as what it is: its outcome is not known.
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { Err } from './errors.js';
import { BIN, PIPE } from './config.js';
import { onLines, sleep } from './util.js';

const TOKEN = randomUUID();   // one per process: the same client after a reconnect
const RETRY_MS = 60000;       // how long a restart may take before a repeated call gives up
const REJOIN_MS = 30000;      // how long an idle client looks for the daemon's successor after losing the daemon

const tryConnect = () => new Promise((resolve) => {
  const s = net.connect(PIPE);
  s.once('connect', () => resolve(s));
  s.once('error', () => resolve(null));
});

export class Client {
  #sock = null; #pending = new Map(); #nextId = 0; #autostart; #info; #opening = null; #ended = false;
  #acks = false;    // this daemon says when it begins a call
  #leases = 0;      // leases this client held when it last connected
  closed = true;

  /** @param {boolean} autostart start the daemon if it is not running  @param {object} info { kind } for doctor */
  static async connect(autostart = true, info = {}) { const c = new Client(autostart, info); await c.#open(autostart); return c; }

  constructor(autostart, info) { this.#autostart = autostart; this.#info = info; }

  /** Connect, unless that is already under way. */
  async #open(autostart) {
    await this.#opening?.catch(() => {});
    if (!this.closed) return;
    this.#opening = this.#join(autostart).finally(() => { this.#opening = null; });
    return this.#opening;
  }
  async #join(autostart) {
    let sock = await tryConnect();
    if (!sock && autostart) {
      // If several clients do this at once the extra daemons find the pipe taken and exit by themselves.
      spawn(process.execPath, [BIN, 'daemon'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      for (let i = 0; i < 100 && !sock; i++) { await sleep(100); sock = await tryConnect(); }
    }
    if (!sock) throw new Err('daemon_unavailable', autostart ? 'Could not start the tabharbor daemon. See ~/.tabharbor/daemon.log.' : 'The tabharbor daemon is not running.');
    this.#sock = sock; this.closed = false; this.#acks = false;
    onLines(sock, (line) => {
      const msg = JSON.parse(line), p = this.#pending.get(msg.id);
      if (!p) return;
      if (msg.started) { p.started = true; return; }
      this.#pending.delete(msg.id);
      msg.error ? p.reject(new Err(msg.error.code, msg.error.message)) : p.resolve(msg.result);
    });
    sock.on('error', () => {});
    sock.on('close', () => {
      if (this.#sock !== sock) return;
      this.closed = true;
      const lost = [...this.#pending.values()]; this.#pending.clear();
      for (const p of lost) p.reject(Object.assign(new Err('connection_lost', 'Lost the connection to the tabharbor daemon.'), { started: p.started || !this.#acks }));
      // An agent can be idle for long. Its helper goes back to the successor at once, so its lease is not taken for
      // abandoned. It never starts a daemon for that: one that was stopped stays stopped until it is needed.
      if (this.#info.kind === 'mcp') this.#rejoin();
    });
    const hello = await this.#send('hello', { pid: process.pid, ppid: process.ppid, kind: this.#info.kind || 'cli', token: TOKEN, acks: true }).catch(() => null);
    this.#acks = !!hello?.acks; this.#leases = hello?.leases ?? 0;
  }
  async #rejoin() {
    for (const end = Date.now() + REJOIN_MS; this.closed && !this.#ended && Date.now() < end;) { await sleep(250); await this.#open(false).catch(() => {}); }
  }

  #send(method, params, signal) {
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, started: false });
      this.#sock.write(JSON.stringify({ id, method, params }) + '\n');
      signal?.addEventListener('abort', () => { if (this.#pending.has(id) && this.#acks) this.#sock.write(JSON.stringify({ id: ++this.#nextId, method: 'cancel', params: { id } }) + '\n'); }, { once: true });
    });
  }

  /** One call. Reconnects first if the connection was lost, and repeats a call that is known not to have begun.
   *  @param {AbortSignal} [signal] aborted when the agent gives the call up */
  async call(method, params = {}, signal) {
    let restarting = 0;   // set once the daemon is known to be handing over: until then nothing is waited out
    for (;;) {
      if (signal?.aborted) throw new Err('cancelled', 'The call was given up before it began.');
      try {
        if (this.closed) await this.#open(this.#autostart);
        return await this.#send(method, params, signal);
      } catch (e) {
        if (e.code === 'connection_lost' && e.started) throw await this.#unknown(method);
        // Between the old daemon letting go and its successor listening there is a gap of moments: waited out, but
        // only during a restart, so a daemon that is simply not running is still reported at once.
        if (e.code === 'retry' || e.code === 'connection_lost') restarting ||= Date.now();
        else if (!(restarting && e.code === 'daemon_unavailable')) throw e;
        if (Date.now() - restarting > RETRY_MS) throw e;
        if (!this.closed && e.code === 'retry') { this.closed = true; this.#sock.destroy(); }   // so the next attempt reaches the successor
        await sleep(250);
      }
    }
  }

  /** The error for a call that had begun when the connection was lost, with what became of the client's lease. */
  async #unknown(method) {
    const back = await this.#open(this.#autostart).then(() => true, () => false);
    const lease = !back ? 'Tabharbor cannot be reached now; see ~/.tabharbor/daemon.log.'
      : this.#leases ? 'Your lease and its tabs carried over: look at the page (snapshot) to see whether it took effect before doing it again.'
        : 'Your lease ended with it: call acquire, and look on the site whether it took effect before doing it again.';
    return new Err('outcome_unknown', `Tabharbor stopped while ${method} was running, so its result was lost. ${lease}`);
  }

  close() { this.#ended = true; this.#sock?.destroy(); }
}
