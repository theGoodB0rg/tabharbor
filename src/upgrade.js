// Loading new code without interrupting anyone. The daemon notices that its own files changed, waits until the code
// has stopped changing and nothing would be lost by a restart (no call running that cannot be repeated, no state a
// restart would drop: see Broker.quiet), checks that the new code loads, and then hands over: it writes its leases
// and tabs to HANDOVER_FILE, lets go of the browser without closing a tab, and starts its successor, which takes the
// tabs back under the same lease ids. Clients see a call answered "retry" at most, and repeat it themselves.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { BIN, ROOT } from './config.js';

const SETTLE_MS = 10000;   // the code must stay unchanged this long: an editor saving file after file is not a release

/** A short hash of the code on disk: every file's name, size and modification time. */
export function fingerprint() {
  const h = crypto.createHash('sha1');
  for (const dir of ['src', 'bin']) {
    for (const f of fs.readdirSync(path.join(ROOT, dir)).sort()) {
      try { const st = fs.statSync(path.join(ROOT, dir, f)); if (st.isFile()) h.update(`${dir}/${f}:${st.size}:${st.mtimeMs}\n`); } catch {}
    }
  }
  try { h.update(`package.json:${fs.statSync(path.join(ROOT, 'package.json')).mtimeMs}`); } catch {}
  return h.digest('hex').slice(0, 10);
}

export class Upgrader {
  running = fingerprint();     // the code this daemon loaded
  #seen = this.running; #since = 0; #broken = null;

  /** True when the code on disk differs from the running code, has settled, and was not found broken. */
  due() {
    const fp = fingerprint();
    if (fp !== this.#seen) { this.#seen = fp; this.#since = Date.now(); }
    return fp !== this.running && fp !== this.#broken && Date.now() - this.#since >= SETTLE_MS;
  }

  /** Does the code on disk load? Null if it does, else why not (and that version is not tried again). */
  check() {
    const r = spawnSync(process.execPath, [BIN, 'daemon', '--selftest'], { encoding: 'utf8', timeout: 30000, windowsHide: true });
    if (r.status === 0) return null;
    this.#broken = fingerprint();
    return (r.stderr || r.error?.message || `exit code ${r.status}`).trim().split('\n').slice(-3).join(' ');
  }

  status(waiting) {
    const disk = fingerprint();
    return { running: this.running, onDisk: disk, pending: disk !== this.running, broken: disk === this.#broken, waiting: disk !== this.running ? waiting : null };
  }
}
