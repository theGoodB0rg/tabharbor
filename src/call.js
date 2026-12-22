// One tool call, from the moment it arrives to its answer: how long it may take in all, whether the agent has given it
// up, and whether it has done anything to the page yet. Whatever runs on behalf of a call finds it with current(), so
// neither has to be passed through every function.
//
// The limit is for the whole call. A limit per browser command (cdp.js) is not enough: a call that sends twenty
// commands to a slow page could otherwise take twenty times as long (a snapshot once took 193 s).
import { AsyncLocalStorage } from 'node:async_hooks';
import { Err } from './errors.js';
import { sleep } from './util.js';

const running = new AsyncLocalStorage();

/** The call being worked on, or null: event handlers and background work belong to no call. */
export function current() { const c = running.getStore(); return c && !c.done ? c : null; }

export class Call {
  acted = false;       // something was sent that acts on the page: from here on a failure may still have had an effect
  inputKind = null;    // the field it typed into: 'secret', 'text', or null if it reached none (audit.js)
  done = false;
  began = 0;           // when its turn came
  onbegin = null;
  slow = [];           // the browser commands that took over a second, for the audit log: ["Runtime.evaluate 4100"]
  #ctl = new AbortController(); #ends = Infinity;

  /** @param {number} limitMs the most its work on a tab may take, counted from when its turn comes */
  constructor(limitMs = Infinity) { this.limitMs = limitMs; }

  /** Run fn as this call. */
  run(fn) { return running.run(this, async () => { try { return await fn(); } finally { this.done = true; } }); }

  /** Its turn has come: the clock runs from now, and whoever sent it can be told that it is being worked on. */
  begin() {
    this.check();
    this.#ends = Date.now() + this.limitMs;
    if (!this.began) { this.began = Date.now(); this.onbegin?.(); }
  }
  /** Do something that takes as long as it takes (saving a large file); afterwards the clock starts afresh. */
  async untimed(fn) { this.#ends = Infinity; try { return await fn(); } finally { this.#ends = Date.now() + this.limitMs; } }
  left() { return this.#ends - Date.now(); }
  took(method, ms) { if (ms > 1000 && this.slow.length < 10) this.slow.push(`${method} ${ms}`); }

  /** The agent gave the call up. Whatever it is waiting for ends now; an action already sent is not undone. */
  cancel(why) { this.#ctl.abort(new Err('cancelled', `${why}. ${this.acted ? 'It had already acted on the page.' : 'It had done nothing to the page.'}`)); }
  get signal() { return this.#ctl.signal; }
  check() { if (this.signal.aborted) throw this.#ctl.signal.reason; }

  /** Wait for p, but no longer than until the call is cancelled. */
  orCancelled(p) {
    const s = this.#ctl.signal;
    if (s.aborted) { p.catch(() => {}); return Promise.reject(s.reason); }
    return new Promise((resolve, reject) => {
      const stop = () => reject(s.reason);
      s.addEventListener('abort', stop, { once: true });
      p.then(resolve, reject).finally(() => s.removeEventListener('abort', stop));
    });
  }
}

/** p, given up when the current call is cancelled. */
export const orCancelled = (p) => current()?.orCancelled(p) ?? p;
/** Sleep on behalf of the current call: ends at once, with 'cancelled', when the agent gives the call up. */
export const pause = (ms) => orCancelled(sleep(ms));
