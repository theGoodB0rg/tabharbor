// Process-level tests: real daemon, real CLI and MCP client processes, real crashes.
import { CHROME_ARGS, cleanupTmp, copyApp, outsider, profileDir, sleep, startSite, until } from './helpers.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { after, before, test } from 'node:test';

const BIN = copyApp();   // never the checkout itself: see copyApp
const HOME = process.env.TABHARBOR_HOME;
// pythonPath: no overlay window pops up on the machine running the tests (watch shows one to the user).
fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify({ defaultBrowser: 'd', pythonPath: 'no-such-python', browsers: { d: { userDataDir: profileDir('d'), args: CHROME_ARGS } } }));

const cli = (...args) => new Promise((resolve) => execFile(process.execPath, [BIN, ...args], (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: stdout.trim(), err: stderr.trim() })));
const ok = async (...args) => { const r = await cli(...args); assert.equal(r.code, 0, `tabharbor ${args.join(' ')} failed: ${r.err}`); return r.out; };
const status = async () => JSON.parse(await ok('status', '--json'));
const wsOf = () => { const [port, p] = fs.readFileSync(path.join(profileDir('d'), 'DevToolsActivePort'), 'utf8').trim().split('\n'); return `ws://127.0.0.1:${port}${p}`; };
const taskPages = async (o) => (await o.pages()).filter((p) => p.url.includes('/page?id='));

/** Minimal MCP client over stdio. */
function mcpClient(...args) {
  const proc = spawn(process.execPath, [BIN, 'mcp', ...args], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = '', id = 0; const pending = new Map();
  proc.stdout.on('data', (d) => { buf += d; for (let i; (i = buf.indexOf('\n')) >= 0;) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); pending.get(m.id)?.(m); pending.delete(m.id); } });
  const request = (method, params) => new Promise((resolve) => { pending.set(++id, resolve); proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const tool = async (name, args = {}) => { const r = (await request('tools/call', { name, arguments: args })).result; return { text: r.content[0].text, title: r.content[0].text.split('\n')[0], isError: !!r.isError }; };
  const cancellable = (name, args) => { request('tools/call', { name, arguments: args }); const requestId = id; return { cancel: () => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } }) + '\n') }; };
  return { proc, request, tool, cancellable };
}

let site, o;
before(async () => { site = await startSite(); });
after(async () => {
  await cli('stop', '--force');
  try { o ||= await outsider(wsOf()); o.send('Browser.close').catch(() => {}); await sleep(500); o.close(); } catch {}
  site.close(); await sleep(500); cleanupTmp();
});

test('six agents cold-starting at once get one daemon, one browser, six separate leases', async () => {
  const leases = await Promise.all(Array.from({ length: 6 }, (_, i) => ok('acquire', `cold-${i}`, '-q')));
  assert.equal(new Set(leases).size, 6);
  const log = fs.readFileSync(path.join(HOME, 'daemon.log'), 'utf8');
  assert.equal(log.match(/listening on/g).length, 1, 'exactly one daemon won the pipe');
  const s = await status();
  assert.equal(s.leases.length, 6);
  o = await outsider(wsOf());
  await Promise.all(leases.map((l, i) => ok('tab_open', `${site.url}/page?id=${i}`, '--lease', l)));
  assert.equal((await taskPages(o)).length, 6);
  assert.equal(await ok('eval', 'document.title', '--lease', leases[3]), 'page 3');
  const bad = await cli('eval', 'document.title', '--lease', 'not-a-lease');
  assert.notEqual(bad.code, 0); assert.match(bad.err, /^no_lease/);
  const refused = await cli('stop');
  assert.match(refused.out + refused.err, /busy/, 'stop must not interrupt active tasks');
  assert.equal((await status()).leases.length, 6);
  await Promise.all(leases.map((l) => ok('release', '--lease', l)));
  await until(async () => (await taskPages(o)).length === 0, 5000, 'tabs closed on release');
});

test('MCP: tools work, and killing the agent process reclaims its lease and closes its tabs', async (t) => {
  const a = mcpClient(), b = mcpClient();
  t.after(() => { a.proc.kill(); b.proc.kill(); });
  const init = await a.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  assert.equal(init.result.serverInfo.name, 'tabharbor');
  const names = (await a.request('tools/list')).result.tools.map((t) => t.name);
  for (const n of ['acquire', 'release', 'tab_open', 'snapshot', 'click', 'eval', 'report_problem', 'extra']) assert.ok(names.includes(n), `missing tool ${n}`);
  for (const n of ['network', 'tab_take', 'audit', 'hover']) assert.ok(!names.includes(n), `${n} should not cost context by default`);
  const listing = (await a.tool('extra')).text;
  for (const n of ['network(', 'tab_take(match:string, steal?:boolean)', 'inspect(target:string)', 'devtools:', 'share:']) assert.ok(listing.includes(n), `extra listing lacks ${n}`);
  const full = mcpClient('--tools', 'all');
  t.after(() => full.proc.kill());
  const allNames = (await full.request('tools/list')).result.tools.map((x) => x.name);
  assert.ok(allNames.includes('network') && !allNames.includes('extra'), '--tools all lists everything and needs no gateway');
  await a.tool('acquire', { task: 'mcp-a' }); await b.tool('acquire', { task: 'mcp-b' });
  // Neither client passes a lease id: each is implicitly confined to its own.
  await a.tool('tab_open', { url: `${site.url}/page?id=mcpA` }); await b.tool('tab_open', { url: `${site.url}/page?id=mcpB` });
  assert.equal((await a.tool('eval', { js: 'document.title' })).title, 'page mcpA');
  assert.equal((await b.tool('eval', { js: 'document.title' })).title, 'page mcpB');
  const viaExtra = await a.tool('extra', { tool: 'tab_list' });                       // an unlisted tool, run through the gateway
  assert.match(viaExtra.text, /mcpA/); assert.doesNotMatch(viaExtra.text, /mcpB/);
  assert.match((await a.tool('extra', { tool: 'network', args: { filter: 'mcpA' } })).text, /200\s+GET\s+document/);
  assert.match((await a.tool('extra', { tool: 'no_such_tool' })).text, /^unknown_tool/);
  const err = await a.tool('click', { target: '#missing' });
  assert.ok(err.isError); assert.match(err.text, /^not_found/);
  assert.equal((await taskPages(o)).length, 2);
  a.proc.kill();                                    // the agent crashes
  await until(async () => (await status()).leases.length === 1, 8000, 'crashed client lease reclaimed');
  await until(async () => (await taskPages(o)).length === 1, 5000, 'crashed client tab closed');
  assert.equal((await b.tool('eval', { js: 'document.title' })).title, 'page mcpB', 'the surviving agent is unaffected');
  b.proc.stdin.end();                               // the agent exits normally without releasing
  await until(async () => (await status()).leases.length === 0, 8000, 'exited client lease reclaimed');
  await until(async () => (await taskPages(o)).length === 0, 5000, 'exited client tab closed');
});

test('a daemon crash leaves no orphan tabs: the next daemon closes them', async () => {
  const lease = await ok('acquire', 'doomed', '-q');
  await ok('tab_open', `${site.url}/page?id=orphan`, '--lease', lease);
  const { pid } = await status();
  process.kill(pid, 'SIGKILL');
  await until(async () => (await cli('status')).out.includes('not running'), 5000, 'daemon dead');
  assert.equal((await taskPages(o)).length, 1, 'the tab outlives the crashed daemon');
  const fresh = await ok('acquire', 'after-crash', '-q');   // starts a new daemon, which reads the journal
  assert.notEqual((await status()).pid, pid);
  await until(async () => (await taskPages(o)).length === 0, 5000, 'orphan tab swept');
  const stale = await cli('tab_list', '--lease', lease);
  assert.match(stale.err, /^no_lease/, 'the old lease is dead, explicitly');
  await ok('release', '--lease', fresh);
});

test('upgrade: a new daemon takes over every lease and tab; agents carry on without noticing', async (t) => {
  const a = mcpClient();
  t.after(() => a.proc.kill());
  await a.tool('acquire', { task: 'mcp-upgrade' });
  await a.tool('tab_open', { url: `${site.url}/quiz` });
  assert.match((await a.tool('extra', { tool: 'watch', args: { timeoutMs: 1000 } })).text, /question: "1\. First question"/);
  assert.match((await a.tool('extra', { tool: 'watch', args: { timeoutMs: 5000 } })).text, /question: "2\. Second question"/);
  const cliLease = await ok('acquire', 'cli-upgrade', '-q');
  await ok('tab_open', `${site.url}/page?id=kept`, '--lease', cliLease);
  const before = await status();
  // A watch that is waiting when the daemon hands over is repeated on the new one, and still returns normally.
  const waiting = a.tool('extra', { tool: 'watch', args: { timeoutMs: 6000 } });
  await sleep(300);
  assert.match(await ok('upgrade'), /upgrading/);
  const w = await waiting;
  assert.ok(!w.isError, `watch across the handover failed: ${w.text}`);
  assert.match(w.text, /Note: Tabharbor restarted to load new code/, 'the agent is told, with its next call');
  const after = await status();
  assert.notEqual(after.pid, before.pid, 'a new daemon runs');
  // The connection to Chrome was kept open by the keeper, so Chrome did not ask the user to Allow again.
  assert.ok(before.browsers[0].keeper?.pid, 'the browser is reached through the keeper');
  assert.deepEqual(after.browsers[0].keeper, before.browsers[0].keeper, 'the same keeper, and no new connection to Chrome');
  assert.deepEqual(after.leases.map((l) => l.task).sort(), ['cli-upgrade', 'mcp-upgrade']);
  assert.equal(after.leases.find((l) => l.task === 'mcp-upgrade').bound, 'client', 'the MCP agent has its lease back on its new connection');
  const siteTabs = async () => (await o.pages()).filter((p) => p.url.startsWith(site.url)).length;
  assert.equal(await siteTabs(), 2, 'no tab was closed or opened');
  // Neither agent repeats anything: same tab names, same lease ids, and the MCP agent still passes no lease.
  assert.equal((await a.tool('eval', { js: 'document.title' })).title, 'quiz');
  assert.equal(await ok('eval', 'document.title', '--lease', cliLease, '--tab', 't1'), 'page kept');
  const next = (await a.tool('tab_open', { url: `${site.url}/page?id=next` })).text;
  assert.match(next, /^opened t2/, 'tab numbering carries on');
  assert.doesNotMatch(next, /restarted/, 'and only once');
  await a.tool('release'); await ok('release', '--lease', cliLease);
  await until(async () => (await siteTabs()) === 0, 5000, 'tabs closed on release');
});

test('upgrade waits for state a restart would drop, unless forced; new code on disk is picked up by itself', async () => {
  const lease = await ok('acquire', 'pinned', '-q');
  await ok('tab_open', `${site.url}/page?id=pinned`, '--lease', lease);
  await ok('emulate', '--device', 'phone', '--lease', lease);
  const refused = await cli('upgrade');
  assert.notEqual(refused.code, 0); assert.match(refused.err, /busy: Not now: task "pinned" has set emulate on t1/);
  assert.match((await status()).code.running, /^[0-9a-f]{10}$/);
  const pid = (await status()).pid;
  const pidNow = async () => (await status().catch(() => ({}))).pid;
  await ok('upgrade', '--force');
  await until(async () => { const p = await pidNow(); return p && p !== pid; }, 15000, 'forced handover');
  assert.match(await ok('tab_list', '--lease', lease), /emulate settings on it were reset/);
  await ok('release', '--lease', lease);
  // Changed code is noticed, left to settle, checked, and handed over to with nobody asking.
  // Code that only has a newer date (a checkout, a test run, an editor saving without a change) is not new code.
  const quiet = await pidNow(), before = (await status()).code.onDisk;
  const file = path.join(path.dirname(BIN), '..', 'src', 'errors.js'), now = new Date();
  fs.utimesSync(file, now, now);
  assert.equal((await status()).code.onDisk, before); assert.equal((await status()).code.pending, false);
  fs.appendFileSync(file, '// changed\n');
  await until(async () => { const p = await pidNow(); return p && p !== quiet; }, 30000, 'automatic upgrade');
  assert.equal((await status()).code.pending, false);
});

test('no call is lost while the daemon restarts, an idle agent keeps its lease, and a call given up ends', async (t) => {
  const idle = mcpClient(), agents = [mcpClient(), mcpClient(), mcpClient()];
  t.after(() => { for (const x of [idle, ...agents]) x.proc.kill(); });
  await idle.tool('acquire', { task: 'idle' });
  await idle.tool('tab_open', { url: `${site.url}/page?id=idle` });
  // Three agents never stop calling while the daemon hands over twice.
  const failed = []; let calls = 0, going = true;
  const busy = agents.map(async (a) => { while (going) { const r = await a.tool('extra', { tool: 'activity' }); calls++; if (r.isError) failed.push(r.text); } });
  for (let i = 0; i < 2; i++) {
    const pid = (await status()).pid;
    await until(async () => (await cli('upgrade')).code === 0, 10000, 'a moment between two calls');
    await until(async () => { const p = (await status().catch(() => ({}))).pid; return p && p !== pid; }, 15000, 'handover');
    await sleep(500);
  }
  going = false; await Promise.all(busy);
  assert.deepEqual(failed, [], `of ${calls} calls`); assert.ok(calls > 50, `${calls} calls were made`);
  // The idle agent made no call since; its helper went back to the new daemon by itself.
  assert.equal((await status()).leases.find((l) => l.task === 'idle').bound, 'client');
  // The agent gives a call up (MCP notifications/cancelled): the tab is free at once.
  const started = Date.now(), given = idle.cancellable('wait', { text: 'never there', timeoutMs: 20000 });
  await sleep(500); given.cancel();
  assert.equal((await idle.tool('eval', { js: 'document.title' })).title, 'page idle');
  assert.ok(Date.now() - started < 5000, 'the wait that was given up is not waited out');
  await idle.tool('release');
});

test('stopping the daemon leaves the shared browser running, and ends the keeper', async () => {
  // The upgrades above happened with no task running: the new daemon took the kept connection up all the same.
  const keeper = (await status()).browsers[0].keeper?.pid;
  assert.ok(keeper, 'a keeper holds the connection');
  await ok('stop');
  await until(async () => (await cli('status')).out.includes('not running'), 5000, 'daemon stopped');
  await until(async () => { try { process.kill(keeper, 0); return false; } catch { return true; } }, 5000, 'keeper exited');
  assert.ok((await o.pages()).length >= 1, 'the browser is still up and still answers');
});
