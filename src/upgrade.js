// Loading new code without interrupting anyone. The daemon notices that its own files changed, waits until the code
// has stopped changing and nothing would be lost by a restart (no call running that cannot be repeated, no state a
// restart would drop: see Broker.quiet), checks that the new code loads, and then hands over: it writes its leases
// and tabs to HANDOVER_FILE, lets go of the browser without closing a tab, and starts its successor, which takes the
// tabs back under the same lease ids. Clients see a call answered "retry" at most, and repeat it themselves.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { BIN, ROOT } from './config.js';

const SETTLE_MS = 10000;   // the code must stay unchanged this long: an editor saving file after file is not a release

/** A short hash of the code on disk: what every file says, not when it was written, so touching a file, or checking out
 *  the same code again, is no new version. The files are read only when a name, size or time has changed. */
let last = { stamp: null, hash: null };
export function fingerprint() {
  const files = ['src', 'bin'].flatMap((d) => fs.readdirSync(path.join(ROOT, d)).sort().map((f) => `${d}/${f}`)).concat('package.json');
  const stamp = files.map((f) => { try { const st = fs.statSync(path.join(ROOT, f)); return `${f}:${st.size}:${st.mtimeMs}`; } catch { return f; } }).join('\n');
  if (stamp !== last.stamp) {
    const h = crypto.createHash('sha1');
    for (const f of files) { try { h.update(`${f}\n`).update(fs.readFileSync(path.join(ROOT, f))); } catch {} }
    last = { stamp, hash: h.digest('hex').slice(0, 10) };
  }
  return last.hash;
}

export class Upgrader {
  running = fingerprint();     // the code this daemon loaded
  #seen = this.running; #since = 0; #broken = null; #good = null;

  /** True when the code on disk differs from the running code, has settled, and was not found broken. */
  due() {
    const fp = fingerprint();
    if (fp !== this.#seen) { this.#seen = fp; this.#since = Date.now(); }
    return fp !== this.running && fp !== this.#broken && Date.now() - this.#since >= SETTLE_MS;
  }

  /** Does the code on disk load? Null if it does, else why not (and that version is not tried again). */
  async check() {
    const fp = fingerprint();
    if (fp === this.#good) return null;
    const why = await new Promise((resolve) => execFile(process.execPath, [BIN, 'daemon', '--selftest'], { encoding: 'utf8', timeout: 30000, windowsHide: true },
      (e, out, err) => resolve(e ? (err || e.message).trim().split('\n').slice(-3).join(' ') : null)));
    if (why) this.#broken = fp; else this.#good = fp;
    return why;
  }

  status(waiting) {
    const disk = fingerprint();
    return { running: this.running, onDisk: disk, pending: disk !== this.running, broken: disk === this.#broken, waiting: disk !== this.running ? waiting : null };
  }
}
