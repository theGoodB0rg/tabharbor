// The permanent record: one JSON line per tool call and per lease event, ordinary work included. It is what lets
// agents be given real power, because whatever they did can be read back afterwards.
import fs from 'node:fs';
import path from 'node:path';

const MAX_BYTES = 20_000_000;   // then the file is rotated to <name>.1 (one generation kept)
const clip = (v, n = 4000) => (typeof v === 'string' && v.length > n ? v.slice(0, n) + `… (+${v.length - n} chars)` : v);
const LEGACY_IMAGE_TOKENS = 1600;   // rows written before image tokens were estimated counted base64 text; cap them

/** What an image costs a model to read, not the length of its base64: Claude's published rule (the image is scaled to
 *  fit 1568 px on its long edge and ~1.15 megapixels, then ~750 pixels per token). Other models differ, but by far
 *  less than base64 length/4 does. Reads the size from the PNG header. */
export function imageTokens(base64png) {
  const b = Buffer.from(base64png.slice(0, 32), 'base64');
  const w = b.readUInt32BE(16), h = b.readUInt32BE(20);
  if (!w || !h) return 0;
  const s = Math.min(1, 1568 / Math.max(w, h), Math.sqrt(1_150_000 / (w * h)));
  return Math.ceil((w * s) * (h * s) / 750);
}
const tokensOf = (r) => (r.img && r.imgTokens === undefined ? Math.min(r.outTokens || 0, LEGACY_IMAGE_TOKENS) : r.outTokens || 0);

export class Audit {
  #file; #writes = 0;
  constructor(file) { this.#file = file; fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); }

  write(entry) {
    try {
      if (this.#writes++ % 200 === 0 && fs.existsSync(this.#file) && fs.statSync(this.#file).size > MAX_BYTES) fs.renameSync(this.#file, this.#file + '.1');
      fs.appendFileSync(this.#file, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 });
    } catch {}   // auditing must never be the reason a task fails
  }

  /** An error message as it will be stored: enough to diagnose afterwards, never unbounded. */
  static message(e) { return e?.message ? clip(String(e.message), 500) : undefined; }

  /** Arguments as they will be stored: no lease id (it is a credential), long values clipped, password text masked. */
  static args(params, secret) {
    const out = {};
    for (const [k, v] of Object.entries(params)) {
      if (k === 'lease' || k === 'detached') continue;
      out[k] = secret && (k === 'value' || k === 'text') ? `(password field, ${String(v).length} chars)` : clip(v);
    }
    return out;
  }

  /** Append a problem report for later refinement: what went wrong, plus the task's last audited actions. */
  static reportProblem(problemsFile, auditFile, { task, what, expected }) {
    const trail = task ? Audit.read(auditFile, { n: 12, task }) : '(no lease given, so no action trail)';
    const entry = `## ${new Date().toISOString()}  task: ${task || 'unknown'}\n\n**What happened:** ${what}\n${expected ? `\n**Expected:** ${expected}\n` : ''}\n**Last actions:**\n\n\`\`\`\n${trail}\n\`\`\`\n\n`;
    fs.appendFileSync(problemsFile, entry, { mode: 0o600 });
  }

  static rows(file) {
    let lines = [];
    for (const f of [file + '.1', file]) { try { lines.push(...fs.readFileSync(f, 'utf8').split('\n').filter(Boolean)); } catch {} }
    return lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  }

  /** Per-tool efficiency and reliability, aggregated from the whole audit log. The evidence for judging trade-offs. */
  static stats(file) {
    const calls = Audit.rows(file).filter((r) => r.tool && !r.event);
    if (!calls.length) return 'no calls recorded yet';
    const by = new Map();
    for (const r of calls) {
      const s = by.get(r.tool) || { n: 0, errors: 0, ms: [], tokens: [] };
      s.n++; if (!r.ok) s.errors++;
      if (typeof r.ms === 'number') s.ms.push(r.ms);
      if (typeof r.outTokens === 'number') s.tokens.push(tokensOf(r));
      by.set(r.tool, s);
    }
    const med = (a) => (a.length ? a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)] : 0);
    const sum = (a) => a.reduce((x, y) => x + y, 0);
    const head = `${'tool'.padEnd(16)}${'calls'.padStart(7)}${'err%'.padStart(7)}${'med ms'.padStart(8)}${'med tok'.padStart(9)}${'tok total'.padStart(11)}`;
    const body = [...by.entries()].sort((a, b) => sum(b[1].tokens) - sum(a[1].tokens)).map(([tool, s]) =>
      `${tool.padEnd(16)}${String(s.n).padStart(7)}${(s.errors / s.n * 100).toFixed(0).padStart(6)}%${String(med(s.ms)).padStart(8)}${String(med(s.tokens)).padStart(9)}${String(sum(s.tokens)).padStart(11)}`);
    const totTok = sum(calls.map(tokensOf));
    return `${calls.length} calls, ${new Set(calls.map((r) => r.task)).size} tasks, ~${totTok} output tokens total\n\n${head}\n${body.join('\n')}`;
  }

  /** Last `n` entries, optionally for one task, formatted for a person. */
  static read(file, { n = 50, task } = {}) {
    let rows = Audit.rows(file);
    if (task) rows = rows.filter((r) => r.task === task);
    return rows.slice(-n).map((r) => {
      const head = `${r.at.replace('T', ' ').slice(0, 19)}  ${(r.task || '-').padEnd(18)} `;
      if (r.event) return `${head}** ${r.event}${r.reason ? ` (${r.reason})` : ''}${r.browser ? ` on ${r.browser}` : ''}`;
      const args = Object.entries(r.args || {}).map(([k, v]) => `${k}=${typeof v === 'string' ? JSON.stringify(v.length > 120 ? v.slice(0, 120) + '…' : v) : JSON.stringify(v)}`).join(' ');
      const outcome = r.ok ? 'ok' : `${r.error}${r.msg ? `: ${clip(r.msg, 160)}` : ''}`;
      return `${head}${r.tool} ${args}${r.tab ? `  [${r.tab} ${r.url || ''}]` : ''}  → ${outcome} ${r.ms}ms`;
    }).join('\n') || 'no audit entries';
  }
}
