// Connection to the daemon, starting it on demand. Used by both the CLI and the MCP server.
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Err } from './errors.js';
import { PIPE } from './config.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'tabharbor.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tryConnect = () => new Promise((resolve) => {
  const s = net.connect(PIPE);
  s.once('connect', () => resolve(s));
  s.once('error', () => resolve(null));
});

export class Client {
  #sock; #buf = ''; #pending = new Map(); #nextId = 0;
  onclose = () => {};

  /** @param {boolean} autostart start the daemon if it is not running */
  static async connect(autostart = true) {
    let sock = await tryConnect();
    if (!sock && autostart) {
      // If several clients do this at once the extra daemons find the pipe taken and exit by themselves.
      spawn(process.execPath, [BIN, 'daemon'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      for (let i = 0; i < 100 && !sock; i++) { await sleep(100); sock = await tryConnect(); }
    }
    if (!sock) throw new Err('daemon_unavailable', autostart ? 'Could not start the tabharbor daemon. See ~/.tabharbor/daemon.log.' : 'The tabharbor daemon is not running.');
    return new Client(sock);
  }

  constructor(sock) {
    this.#sock = sock;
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
      for (const p of this.#pending.values()) p.reject(new Err('daemon_unavailable', 'Lost the connection to the tabharbor daemon; its leases and tabs were released.'));
      this.#pending.clear(); this.closed = true; this.onclose();
    });
  }

  call(method, params = {}) {
    if (this.closed) return Promise.reject(new Err('daemon_unavailable', 'Not connected to the tabharbor daemon.'));
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => { this.#pending.set(id, { resolve, reject }); this.#sock.write(JSON.stringify({ id, method, params }) + '\n'); });
  }

  close() { this.#sock.destroy(); }
}
