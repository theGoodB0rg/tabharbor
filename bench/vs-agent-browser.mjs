// Head-to-head token cost: Tabharbor (through its real MCP server) vs agent-browser (its CLI, as an agent calls it
// through a shell tool). Both drive a throwaway headless browser, never the user's Chrome: Tabharbor runs a private
// daemon under a temp TABHARBOR_HOME with browser "isolated"; agent-browser runs a named session without --cdp.
//
//   node bench/vs-agent-browser.mjs [--no-web]        (--no-web: local fixture only, no public sites)
//
// Tokens are estimated at 4 characters a token for both tools (the same rule `tabharbor stats` uses) and images by
// Claude's pixel rule, so the ratio between the tools is fair even though absolute numbers are approximate.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { imageTokens } from '../src/audit.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'tabharbor.js');
const AB = process.platform === 'win32'
  ? path.join(process.env.APPDATA, 'npm', 'node_modules', 'agent-browser', 'bin', 'agent-browser-win32-x64.exe') : 'agent-browser';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'th-bench-'));
const SESSION = 'iso-thbench';
// What the browser-control skill makes an agent type on every call (counted as input; the run itself uses SESSION).
const AB_PREFIX = 'agent-browser --cdp "ws://127.0.0.1:9222/devtools/browser" --session daily-bench --pin-tab ';
const WEB = !process.argv.includes('--no-web');
const tok = (s) => Math.ceil((s || '').length / 4);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- local fixture: a realistic small app page (nav, form, a table of orders) ------------------------------------
const ORDERS = Array.from({ length: 20 }, (_, i) => `<tr><td>${1001 + i}</td><td>Customer ${i + 1}</td><td>${['paid', 'pending', 'refunded'][i % 3]}</td><td>$${(19.5 * (i + 1)).toFixed(2)}</td><td><a href="/order/${1001 + i}">View</a></td></tr>`).join('');
const APP = `<!doctype html><title>Acme Orders</title>
<header><nav aria-label="Main"><a href="/">Home</a> <a href="/orders">Orders</a> <a href="/customers">Customers</a> <a href="/reports">Reports</a> <a href="/settings">Settings</a> <a href="/help">Help</a></nav></header>
<main><h1>Orders</h1>
<section id="signup"><h2>Add customer</h2><form onsubmit="event.preventDefault(); document.getElementById('msg').textContent = 'Saved ' + document.getElementById('name').value + ' on the ' + document.getElementById('plan').value + ' plan'">
<label>Name <input id="name"></label> <label>Email <input id="email" type="email"></label>
<label>Plan <select id="plan"><option>Free</option><option>Pro</option><option>Team</option></select></label>
<label><input type="checkbox" id="agree"> I agree to the terms</label> <button id="save">Save</button></form><p id="msg" role="status"></p></section>
<section><h2>Recent orders</h2><table id="orders"><thead><tr><th>ID</th><th>Customer</th><th>Status</th><th>Total</th><th></th></tr></thead><tbody>${ORDERS}</tbody></table></section></main>
<footer><p>Acme Inc. · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a></p></footer>`;
const server = http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/html' }); s.end(APP); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const LOCAL = `http://127.0.0.1:${server.address().port}/app`;

// ---- the two drivers ---------------------------------------------------------------------------------------------
class Tabharbor {
  #p; #rl; #next = 1; #pending = new Map();
  constructor() {
    const env = { ...process.env, TABHARBOR_HOME: path.join(TMP, 'th-home'), TABHARBOR_TOOLS: 'core' };
    fs.mkdirSync(env.TABHARBOR_HOME, { recursive: true });
    // A private config whose only real browser is a throwaway dir, so nothing can reach the user's Chrome.
    fs.writeFileSync(path.join(env.TABHARBOR_HOME, 'config.json'), JSON.stringify({ browsers: { default: { userDataDir: path.join(TMP, 'unused-profile') } } }));
    this.env = env;
    this.#p = spawn(process.execPath, [BIN, 'mcp'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
    this.#rl = readline.createInterface({ input: this.#p.stdout });
    this.#rl.on('line', (l) => { const m = JSON.parse(l); this.#pending.get(m.id)?.(m); this.#pending.delete(m.id); });
  }
  req(method, params) {
    const id = this.#next++;
    return new Promise((res) => { this.#pending.set(id, res); this.#p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  }
  async run(name, args = {}) {
    const t0 = Date.now();
    const m = await this.req('tools/call', { name, arguments: args });
    const ms = Date.now() - t0;
    const content = m.result?.content || [];
    const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    const img = content.find((c) => c.type === 'image');
    return { input: name + JSON.stringify(args), text, imgTokens: img ? imageTokens(img.data) : 0, ms, error: !!m.result?.isError, tokensIn: 0 };
  }
  async stop() {
    this.#p.stdin.end();
    await new Promise((r) => spawn(process.execPath, [BIN, 'stop', '--force'], { env: this.env, stdio: 'ignore' }).on('exit', r));
  }
}

/** One agent-browser command. Resolves on process exit, not pipe close: the first command of a session leaves a daemon
 *  holding stdout open (vercel-labs/agent-browser#1407), which is exactly what hangs a shell tool. */
function ab(args, { file } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let out = '';
    const p = spawn(AB, ['--session', SESSION, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('exit', async (code) => {
      const ms = Date.now() - t0;
      await sleep(150);                                   // let the last buffered chunk land
      const quoted = args.map((a) => (/[\s"'()]/.test(a) ? JSON.stringify(a) : a)).join(' ');
      const imgTokens = file && fs.existsSync(file) ? imageTokens(fs.readFileSync(file).toString('base64')) : 0;
      resolve({ input: 'Bash' + JSON.stringify({ command: AB_PREFIX + quoted }), text: out.trimEnd(), imgTokens, ms, error: code !== 0 });
    });
  });
}

// ---- the tasks -----------------------------------------------------------------------------------------------------
// Each step names the same intent in both tools. `extra: true` rows are measured but kept out of the default totals.
const ROWS_JS = "[...document.querySelectorAll('#orders tbody tr')].map((r) => ({ id: r.cells[0].textContent, customer: r.cells[1].textContent, status: r.cells[2].textContent, total: r.cells[3].textContent }))";
const SITES = [
  { name: 'local app', url: LOCAL, within: '#signup' },
  ...(WEB ? [
    { name: 'Wikipedia article', url: 'https://en.wikipedia.org/wiki/Web_browser', within: 'table.infobox' },
    { name: 'Hacker News', url: 'https://news.ycombinator.com/', within: '#bigbox' },
    { name: 'GitHub repo', url: 'https://github.com/nodejs/node', within: 'article.markdown-body' },
    { name: 'MDN reference', url: 'https://developer.mozilla.org/en-US/docs/Web/HTML/Element/input', within: 'main' },
  ] : []),
];
const READ_STEPS = (s, first) => [
  { step: 'open', th: first ? ['tab_open', { url: s.url }] : ['navigate', { url: s.url }], ab: ['open', s.url] },
  { step: 'snapshot (full)', th: ['snapshot', {}], ab: ['snapshot'] },
  { step: 'snapshot (interactive)', th: ['snapshot', { interactive: true }], ab: ['snapshot', '-i'] },
  { step: 'snapshot (one region)', th: ['snapshot', { within: s.within }], ab: ['snapshot', '-s', s.within] },
  { step: 'page text', th: ['text', {}], ab: ['get', 'text', 'body'] },
  { step: 'snapshot (full, uncapped)', extra: true, th: ['snapshot', { maxChars: 10_000_000 }], ab: ['snapshot'] },
  { step: 'page text (uncapped)', extra: true, th: ['text', { maxChars: 10_000_000 }], ab: ['get', 'text', 'body'] },
  { step: 'page text (ab read)', extra: true, th: null, ab: ['read'] },
];
const shot = path.join(TMP, 'ab-shot.png');
const FLOW = [   // fill a form and check the result, then pull table rows as data, then look at the page
  { step: 'fill name', th: ['fill', { target: '#name', value: 'Ada Lovelace' }], ab: ['fill', '#name', 'Ada Lovelace'] },
  { step: 'fill email', th: ['fill', { target: '#email', value: 'ada@example.com' }], ab: ['fill', '#email', 'ada@example.com'] },
  { step: 'choose plan', th: ['fill', { target: '#plan', value: 'Pro' }], ab: ['select', '#plan', 'Pro'] },
  { step: 'tick checkbox', th: ['click', { target: '#agree' }], ab: ['check', '#agree'] },
  { step: 'click Save', th: ['click', { target: '#save' }], ab: ['click', '#save'] },
  { step: 'see what changed', th: ['snapshot', { changes: true }], ab: ['snapshot', '--delta'] },
  { step: 'read table as data', th: ['eval', { js: ROWS_JS }], ab: ['eval', ROWS_JS] },
  { step: 'screenshot (viewed)', th: ['screenshot', {}], ab: ['screenshot', shot], file: shot },
];

// ---- run -----------------------------------------------------------------------------------------------------------
const rows = [];
const record = (site, s, tool, r) => rows.push({ site, step: s.step, extra: !!s.extra, tool, in: tok(r.input), out: tok(r.text) + r.imgTokens, ms: r.ms, error: r.error, text: r.text });

const th = new Tabharbor();
await th.req('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bench', version: '1' } });
const list = (await th.req('tools/list', {})).result.tools;
const init = (await th.req('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bench', version: '1' } })).result;
const fixed = {
  thSchemas: tok(JSON.stringify(list)), thInstructions: tok(init.instructions), thTools: list.length,
  thSkill: tok(fs.readFileSync(path.join(os.homedir(), '.claude', 'skills', 'tabharbor', 'SKILL.md'), 'utf8')),
  abSkill: tok(fs.readFileSync(path.join(os.homedir(), '.claude', 'skills', 'browser-control', 'SKILL.md'), 'utf8')),
};

const acq = await th.run('acquire', { task: 'bench', browser: 'isolated' });
record('lease', { step: 'acquire' }, 'tabharbor', acq);
if (acq.error) { console.error('acquire failed:', acq.text); await th.stop(); process.exit(1); }

for (const [i, s] of SITES.entries()) {
  for (const st of READ_STEPS(s, i === 0)) {
    // Interleave per step so a live page changes as little as possible between the two measurements.
    if (st.th) record(s.name, st, 'tabharbor', await th.run(...st.th));
    if (st.ab) record(s.name, st, 'agent-browser', await ab(st.ab));
    if (st.step === 'open') await sleep(2000);           // let SPAs settle; not counted
  }
  if (i === 0) {
    // Baselines for the "what changed" step, then the interaction flow on the local app.
    await th.run('snapshot', {}); await ab(['snapshot', '--delta']);
    for (const st of FLOW) {
      record(s.name, st, 'tabharbor', await th.run(...st.th));
      record(s.name, st, 'agent-browser', await ab(st.ab, { file: st.file }));
    }
  }
}
record('lease', { step: 'release' }, 'tabharbor', await th.run('release', {}));
await ab(['close']);
await th.stop();
server.close();

// agent-browser's own MCP mode, for reference: what its schemas would cost if used that way instead of the CLI.
fixed.abMcpSchemas = await new Promise((resolve) => {
  const p = spawn(AB, ['mcp'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const rl = readline.createInterface({ input: p.stdout });
  const done = (v) => { clearTimeout(t); try { p.kill(); } catch {} resolve(v); };
  const t = setTimeout(() => done(null), 15000);
  rl.on('line', (l) => { try { const m = JSON.parse(l); if (m.id === 2) done({ tokens: tok(JSON.stringify(m.result.tools)), tools: m.result.tools.length }); } catch {} });
  const send = (o) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bench', version: '1' } } });
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/list', params: {} });
});

// ---- report --------------------------------------------------------------------------------------------------------
const stamp = new Date().toISOString().slice(0, 10);
const outDir = path.join(ROOT, 'bench', 'results');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, `${stamp}.json`), JSON.stringify({ fixed, rows }, null, 2));

const pair = new Map();
for (const r of rows) { const k = `${r.site}\u0000${r.step}`; if (!pair.has(k)) pair.set(k, { site: r.site, step: r.step, extra: r.extra }); pair.get(k)[r.tool] = r; }
const cell = (r) => (!r ? '—' : `${r.out.toLocaleString()}${r.error ? ' ✗' : ''}`);
const ratio = (a, b) => (a && b && b.out ? (a.out / b.out).toFixed(2) + '×' : '');
const lines = ['| Site | Step | Tabharbor out | agent-browser out | TH / AB | TH ms | AB ms |', '|---|---|--:|--:|--:|--:|--:|'];
for (const p of pair.values()) lines.push(`| ${p.site} | ${p.step}${p.extra ? ' *' : ''} | ${cell(p.tabharbor)} | ${cell(p['agent-browser'])} | ${ratio(p.tabharbor, p['agent-browser'])} | ${p.tabharbor?.ms ?? ''} | ${p['agent-browser']?.ms ?? ''} |`);
const totals = (tool, pred) => rows.filter((r) => r.tool === tool && !r.extra && pred(r)).reduce((a, r) => ({ in: a.in + r.in, out: a.out + r.out, n: a.n + 1, err: a.err + r.error }), { in: 0, out: 0, n: 0, err: 0 });
const scopes = [['Whole run', () => true], ['Local app (read + form flow)', (r) => r.site === 'local app'], ...(WEB ? [['Public sites (reading)', (r) => r.site !== 'local app' && r.site !== 'lease']] : [])];
const tot = ['| Scope | Tool | Calls | Input tok | Output tok | Errors |', '|---|---|--:|--:|--:|--:|'];
for (const [label, pred] of scopes) for (const tool of ['tabharbor', 'agent-browser']) {
  const t = totals(tool, (r) => pred(r) || (label === 'Whole run' && r.site === 'lease'));
  tot.push(`| ${label} | ${tool} | ${t.n} | ${t.in.toLocaleString()} | ${t.out.toLocaleString()} | ${t.err} |`);
}
const md = `# Tabharbor vs agent-browser: token cost (${stamp})

Same steps, same pages, run back to back. Tabharbor through its MCP server (core tools), agent-browser through its CLI
as an agent calls it from a shell tool. Tokens ≈ characters / 4 for both; images by Claude's pixel rule.
Agent-browser input is counted with the \`--cdp … --session … --pin-tab\` prefix the browser-control skill requires on every call.

## Fixed cost (paid once per conversation, before any page is read)

| | Tokens |
|---|--:|
| Tabharbor MCP tool schemas (${fixed.thTools} tools listed) | ${fixed.thSchemas.toLocaleString()} |
| Tabharbor MCP server instructions | ${fixed.thInstructions.toLocaleString()} |
| Tabharbor skill (when loaded) | ${fixed.thSkill.toLocaleString()} |
| agent-browser via Bash: schemas | 0 (Bash is already loaded) |
| browser-control skill (when loaded) | ${fixed.abSkill.toLocaleString()} |
| agent-browser's own MCP server, if used instead (${fixed.abMcpSchemas?.tools ?? '?'} tools) | ${fixed.abMcpSchemas ? fixed.abMcpSchemas.tokens.toLocaleString() : 'not measured'} |

## Totals (default rows only; * rows excluded)

${tot.join('\n')}

## Every step (output tokens; ✗ = the call failed)

${lines.join('\n')}

\\* measured for context, not in the totals: uncapped variants (Tabharbor cuts snapshot/text at 30,000 chars by default), and agent-browser \`read\`.
`;
fs.writeFileSync(path.join(outDir, `${stamp}.md`), md);
console.log(md);
fs.rmSync(TMP, { recursive: true, force: true });
