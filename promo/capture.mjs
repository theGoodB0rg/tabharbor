// Records a real Tabharbor session for the trailer: three agents (three separate MCP servers, as three coding agents
// would run them) working in one browser at once, an ownership refusal, a hand-off to a person, and a crashed agent
// whose tabs are cleaned up. Everything runs against a private daemon and a throwaway headless Chrome, never the
// user's browser. Output: promo/capture/session.json (every call, its real output and timing) and screenshots.
//
//   node promo/capture.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, '..', 'bin', 'tabharbor.js');
const OUT = path.join(HERE, 'capture');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'th-promo-'));
const HOME = path.join(TMP, 'home');
fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(HOME, { recursive: true });
// A throwaway, headless "shared" browser stands in for the user's Chrome, so tabs_all, tab_take and handoff work.
const PROFILE = path.join(TMP, 'chrome');
const CHROME_ARGS = ['--headless=new', '--window-size=1440,900', '--hide-scrollbars', '--disable-features=HttpsFirstBalancedModeAutoEnable'];
fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify({ browsers: { default: { userDataDir: PROFILE, args: CHROME_ARGS } }, notifyOnHandoff: false }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = http.createServer((q, s) => {
  const f = path.join(HERE, 'fixtures', path.basename(q.url.split('?')[0]) + '.html');
  if (!fs.existsSync(f)) { s.writeHead(404); return s.end(); }
  s.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); s.end(fs.readFileSync(f));
});
await new Promise((r) => { server.once('error', () => server.listen(0, '127.0.0.1', r)); server.listen(80, '127.0.0.1', r); });
const PORT = server.address().port;
// *.localhost resolves to this machine in Chrome, so each fictional app gets its own host name.
const SITE = (n) => `http://${n}.localhost${PORT === 80 ? '' : ':' + PORT}/${n}`;

const T0 = Date.now();
const log = [];
class Agent {
  #next = 1; #pending = new Map();
  constructor(name, color) {
    this.name = name; this.color = color;
    this.p = spawn(process.execPath, [BIN, 'mcp'], { env: { ...process.env, TABHARBOR_HOME: HOME, TABHARBOR_TOOLS: 'all' }, stdio: ['pipe', 'pipe', 'inherit'] });
    readline.createInterface({ input: this.p.stdout }).on('line', (l) => { const m = JSON.parse(l); this.#pending.get(m.id)?.(m); this.#pending.delete(m.id); });
  }
  req(method, params) {
    const id = this.#next++;
    return new Promise((res) => { this.#pending.set(id, res); this.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  }
  async init() { await this.req('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: this.name, version: '1' } }); }
  async call(tool, args = {}, shot) {
    const start = Date.now() - T0;
    const m = await this.req('tools/call', { name: tool, arguments: args });
    const text = (m.result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    const row = { agent: this.name, tool, args, text, error: !!m.result?.isError, start, end: Date.now() - T0 };
    if (shot) { await this.req('tools/call', { name: 'screenshot', arguments: { path: path.join(OUT, shot + '.png') } }); row.shot = shot; }
    log.push(row);
    console.log(`[${this.name}] ${tool} ${JSON.stringify(args)}\n  ${text.split('\n').join('\n  ')}${row.error ? '  (error)' : ''}`);
    return row;
  }
}

/** Raw CDP into the throwaway Chrome, standing in for the person at the screen during the hand-off. */
async function asUser(urlPart, fn) {
  const [port] = fs.readFileSync(path.join(PROFILE, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const t = targets.find((x) => x.type === 'page' && x.url.includes(urlPart));
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  let id = 0; const wait = new Map();
  ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); wait.get(m.id)?.(m.result); });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; wait.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  try { return await fn(send); } finally { ws.close(); }
}

const claude = new Agent('Claude Code', 'violet');
const codex = new Agent('Codex', 'teal');
const gemini = new Agent('Gemini CLI', 'coral');
await Promise.all([claude, codex, gemini].map((a) => a.init()));

// 1. Three agents start at once, each in its own lease.
await Promise.all([
  claude.call('acquire', { task: 'reconcile-invoices' }),
  codex.call('acquire', { task: 'update-crm' }),
  gemini.call('acquire', { task: 'find-flights' }),
]);
await Promise.all([
  claude.call('tab_open', { url: SITE('ledgerly') }, 'ledgerly-0'),
  codex.call('tab_open', { url: SITE('pipewave') }, 'pipewave-0'),
  gemini.call('tab_open', { url: SITE('skyroute') }, 'skyroute-0'),
]);

// 2. They work in parallel.
await Promise.all([
  (async () => {
    await claude.call('snapshot', { interactive: true });
    await claude.call('click', { target: 'text=Mark paid' }, 'ledgerly-1');
    await claude.call('click', { target: 'text=Mark paid' });
    await claude.call('eval', { js: '[...document.querySelectorAll("#inv tbody tr")].map(r => ({ invoice: r.cells[0].innerText, status: r.cells[4].innerText }))' }, 'ledgerly-2');
  })(),
  (async () => {
    await codex.call('fill', { target: '#note', value: 'Demo went well. Send the proposal and security pack by Friday.' });
    await codex.call('fill', { target: '#stage', value: 'Proposal' }, 'pipewave-1');
    await codex.call('click', { target: '#save' }, 'pipewave-2');
  })(),
  (async () => {
    await gemini.call('fill', { target: '#from', value: 'Lisbon (LIS)' });
    await gemini.call('fill', { target: '#to', value: 'Tokyo (NRT)' }, 'skyroute-1');
    await gemini.call('click', { target: '#go' }, 'skyroute-2');
  })(),
]);

// 3. Codex reaches for a tab Claude Code is using: refused, and told who holds it.
await codex.call('tabs_all');
await codex.call('tab_take', { match: 'Ledgerly' });

// 4. A captcha only a person should solve: Gemini hands the tab over and waits.
const handoff = gemini.call('handoff', { ask: 'Please tick "I\'m not a robot" so I can read the live fares.', selector: '#verified', minutes: 1 });
await sleep(2500);
await asUser('skyroute', async (send) => {
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUT, 'handoff.png'), Buffer.from(shot.data, 'base64'));
  await sleep(800);
  await send('Runtime.evaluate', { expression: 'document.getElementById("human").click()' });
});
log.push({ agent: 'You', tool: 'user', text: 'ticked the checkbox', start: Date.now() - T0, end: Date.now() - T0 });
await handoff;
await gemini.req('tools/call', { name: 'screenshot', arguments: { path: path.join(OUT, 'skyroute-3.png') } });

// 5. Gemini's process dies mid-task. Its lease is reclaimed and its tabs close; the others carry on.
await sleep(500);
gemini.p.kill();
log.push({ agent: 'Gemini CLI', tool: 'crash', text: 'process killed', start: Date.now() - T0, end: Date.now() - T0 });
await sleep(1500);
await claude.call('tabs_all', { changes: true });

// 6. The others finish and release: their tabs close with them.
await Promise.all([claude.call('release'), codex.call('release')]);

fs.writeFileSync(path.join(OUT, 'session.json'), JSON.stringify(log, null, 1));
claude.p.stdin.end(); codex.p.stdin.end();
await new Promise((r) => spawn(process.execPath, [BIN, 'stop', '--force'], { env: { ...process.env, TABHARBOR_HOME: HOME }, stdio: 'ignore' }).on('exit', r));
server.close();
console.log('\nWrote', OUT);
process.exit(0);
