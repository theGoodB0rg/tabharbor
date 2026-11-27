// The permanent record: one JSON line per tool call and per lease event, ordinary work included. It is what lets
// agents be given real power, because whatever they did can be read back afterwards.
import fs from 'node:fs';
import path from 'node:path';

const MAX_BYTES = 20_000_000;   // then the file is rotated to <name>.1 (one generation kept)
const clip = (v) => (typeof v === 'string' && v.length > 4000 ? v.slice(0, 4000) + `… (+${v.length - 4000} chars)` : v);

export class Audit {
  #file; #writes = 0;
  constructor(file) { this.#file = file; fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); }

  write(entry) {
    try {
      if (this.#writes++ % 200 === 0 && fs.existsSync(this.#file) && fs.statSync(this.#file).size > MAX_BYTES) fs.renameSync(this.#file, this.#file + '.1');
      fs.appendFileSync(this.#file, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 });
    } catch {}   // auditing must never be the reason a task fails
  }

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

  /** Last `n` entries, optionally for one task, formatted for a person. */
  static read(file, { n = 50, task } = {}) {
    let lines = [];
    for (const f of [file + '.1', file]) { try { lines.push(...fs.readFileSync(f, 'utf8').split('\n').filter(Boolean)); } catch {} }
    let rows = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    if (task) rows = rows.filter((r) => r.task === task);
    return rows.slice(-n).map((r) => {
      const head = `${r.at.replace('T', ' ').slice(0, 19)}  ${(r.task || '-').padEnd(18)} `;
      if (r.event) return `${head}** ${r.event}${r.reason ? ` (${r.reason})` : ''}${r.browser ? ` on ${r.browser}` : ''}`;
      const args = Object.entries(r.args || {}).map(([k, v]) => `${k}=${typeof v === 'string' ? JSON.stringify(v.length > 120 ? v.slice(0, 120) + '…' : v) : JSON.stringify(v)}`).join(' ');
      return `${head}${r.tool} ${args}${r.tab ? `  [${r.tab} ${r.url || ''}]` : ''}  → ${r.ok ? 'ok' : r.error} ${r.ms}ms`;
    }).join('\n') || 'no audit entries';
  }
}
