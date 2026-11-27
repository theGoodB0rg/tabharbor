// Every failure an agent can see carries a stable machine-readable code. Nothing is ever "recovered" by guessing.
export class Err extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) { super(message); this.code = code; }
}

export const toWire = (e) => ({ code: e?.code || 'internal', message: e?.message || String(e) });
