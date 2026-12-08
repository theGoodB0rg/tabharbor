// Connection to the daemon, starting it on demand. Used by both the CLI and the MCP server.
// When the daemon restarts onto new code (upgrade.js) a call may be answered "retry": the client reconnects, says who
// it is again (its token, so the daemon gives it back its leases) and repeats the call. Nothing else is retried: a
// daemon that died is reported, never papered over.
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { Err } from './errors.js';
import { BIN, PIPE } from './config.js';

const TOKEN = randomUUID();   // one per process: the same client after a reconnect
const RETRY_MS = 60000;       // how long a restart may take before a repeated call gives up
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tryConnect = () => new Promise((resolve) => {
  const s = net.connect(PIPE);
  s.once('connect', () => resolve(s));
  s.once('error', () => resolve(null));
});

export class Client {
  #sock = null; #buf = ''; #pending = new Map(); #nextId = 0; #autostart; #info;
  closed = true;
  onclose = () => {};

  /** @param {boolean} autostart start the daemon if it is not running  @param {object} info { kind } for doctor */
  static async connect(autostart = true, info = {}) { const c = new Client(autostart, info); await c.#open(); return c; }

  constructor(autostart, info) { this.#autostart = autostart; this.#info = info; }

  async #open() {
    let sock = await tryConnect();
    if (!sock && this.#autostart) {
      // If several clients do this at once the extra daemons find the pipe taken and exit by themselves.
      spawn(process.execPath, [BIN, 'daemon'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      for (let i = 0; i < 100 && !sock; i++) { await sleep(100); sock = await tryConnect(); }
    }
    if (!sock) throw new Err('daemon_unavailable', this.#autostart ? 'Could not start the tabharbor daemon. See ~/.tabharbor/daemon.log.' : 'The tabharbor daemon is not running.');
    this.#sock = sock; this.#buf = ''; this.closed = false;
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      this.#buf += chunk;
      for (let i; (i = this.#buf.indexOf('\n')) >= 0;) {
        const msg = JSON.parse(this.#buf.slice(0, i)); this.#buf = this.#buf.slice(i + 1);
        const p = this.#pending.get(msg.id); this.#pending.delete(msg.id);
        if (p) msg.error ? p.reject(new Err(msg.error.code, msg.error.message)) : p.resolve(msg.result);
      }
    });
    sock.on('error', () => {});
    sock.on('close', () => {
      if (this.#sock !== sock) return;
      for (const p of this.#pending.values()) p.reject(new Err('daemon_unavailable', 'Lost the connection to the tabharbor daemon; its leases and tabs were released.'));
      this.#pending.clear(); this.closed = true; this.onclose();
    });
    await this.#send('hello', { pid: process.pid, ppid: process.ppid, kind: this.#info.kind || 'cli', token: TOKEN }).catch(() => {});
  }

  #send(method, params) {
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => { this.#pending.set(id, { resolve, reject }); this.#sock.write(JSON.stringify({ id, method, params }) + '\n'); });
  }

  /** One call. Reconnects first if the connection was lost, and repeats a call the daemon answered "retry". */
  async call(method, params = {}) {
    let restarting = 0;   // set once the daemon said it is handing over: until then nothing is waited out
    for (;;) {
      try {
        if (this.closed) await this.#open();
        return await this.#send(method, params);
      } catch (e) {
        // Between the old daemon letting go and its successor listening there is a gap of moments: waited out, but
        // only after a "retry", so a daemon that is simply not running is still reported at once.
        if (e.code === 'retry') restarting ||= Date.now();
        else if (!(restarting && e.code === 'daemon_unavailable')) throw e;
        if (Date.now() - restarting > RETRY_MS) throw e;
        if (!this.closed) { this.#sock.destroy(); this.closed = true; }   // so the next attempt reaches the successor
        await sleep(250);
      }
    }
  }

  close() { this.#sock?.destroy(); }
}
