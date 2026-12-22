#!/usr/bin/env node
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GUIDE, TOOLS, TOOL } from '../src/tools.js';
import { Client } from '../src/client.js';
import { AUDIT_FILE, CONFIG_FILE, HOME, LOG_FILE, PROBLEMS_FILE, findChrome, loadConfig } from '../src/config.js';
import { Audit } from '../src/audit.js';

const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'));
const [cmd, ...rest] = process.argv.slice(2);

const HELP = `tabharbor ${pkg.version} — one logged-in browser, many agents, no collisions

  tabharbor mcp [--tools <packs>]    run as an MCP server over stdio (configure this in your agents).
                                     Lists the core tools; the rest go through its "extra" tool.
                                     --tools core,devtools | all lists more up front (packs: core, page, devtools, share, device, net)
  tabharbor status                   who holds which lease and tabs
  tabharbor log [-n 50] [--task x]   the audit log: every action every agent took, and its outcome
  tabharbor problems                 problems agents reported about this tool, for refinement
  tabharbor stats                    per-tool output tokens, latency and error rate (efficiency over time)
  tabharbor doctor [--prune]         check Chrome, browsers and the daemon, and list every MCP helper process
                                     with its parent session; --prune ends helpers whose session has exited
                                     (--idle-hours N also ends helpers idle that long that hold no lease)
  tabharbor evict <id-prefix|task>   reclaim a lease by hand and close its tabs
  tabharbor stop [--force]           stop the daemon and close its connections to Chrome, so Chrome asks to Allow
                                     again next time (refused while tasks are active unless --force)
  tabharbor upgrade [--force]        restart the daemon onto the code on disk now, keeping every lease and tab.
                                     It does this by itself when its code changes, at a moment nothing is lost;
                                     --force does not wait for that (tab settings such as emulate are reset).
                                     Chrome is not asked to Allow again: its connection is kept open meanwhile

Agent commands (the same tools the MCP server exposes):
  tabharbor acquire <task> [--browser <name>|isolated] [--owner-pid <pid>] [-q]
  tabharbor <tool> [args] --lease <id>        (or set TABHARBOR_LEASE)

${GUIDE.map((g) => `${g.title}:\n${g.tools.filter((n) => n !== 'acquire').map((n) => TOOL.get(n)).map((t) => `  ${(t.name + ' ' + (t.args || []).map((a) => `<${a}>`).join(' ')).padEnd(26)} ${firstSentence(t.description)}`).join('\n')}`).join('\n\n')}

Options are --name value (camelCase or kebab-case). --json prints the raw result.
tabharbor help <tool> shows every option of one tool.
Config: ${CONFIG_FILE}`;

// The first sentence, not the text up to the first ". ": "e.g. Enter" must not end it.
function firstSentence(s) { return s.split(/(?<!\b(?:e\.g|i\.e|etc))\.\s/)[0].replace(/\.$/, ''); }

/** Everything about one tool: usage line, full description, every option with its type. */
function toolHelp(t) {
  const opts = Object.entries(t.params).map(([k, v]) => {
    const flag = '--' + k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
    const type = v.enum ? v.enum.join('|') : v.type === 'boolean' ? '' : v.type === 'array' ? '<value…>' : `<${v.type}>`;
    const tags = [(t.required || []).includes(k) && 'required', (t.args || []).includes(k) && 'or positional'].filter(Boolean);
    return `  ${(flag + ' ' + type).padEnd(30)} ${v.description || ''}${tags.length ? ` (${tags.join(', ')})` : ''}`;
  });
  return `${['tabharbor', t.name, ...(t.args || []).map((a) => ((t.required || []).includes(a) ? `<${a}>` : `[${a}]`))].join(' ')} [options]\n\n${t.description}\n\n${opts.join('\n') || '  (no options)'}`;
}

/** `--kebab-or-camel value` pairs plus positionals, typed from the tool's schema. */
function parseArgs(tool, argv) {
  const params = {}; const positional = []; let json = false, quiet = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') { json = true; continue; }
    if (a === '-q' || a === '--quiet') { quiet = true; continue; }
    if (!a.startsWith('--')) { positional.push(a); continue; }
    const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const type = tool?.params[key]?.type;
    if (tool && !type) fail(`Unknown option ${a} for ${tool.name}. Its options: tabharbor help ${tool.name}`);
    if (type === 'boolean') params[key] = true;
    else if (type === 'array') { params[key] = []; while (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) params[key].push(item(tool.params[key], argv[++i])); }
    else { const v = argv[++i]; if (v === undefined) fail(`${a} needs a value`); params[key] = type === 'number' ? Number(v) : v; }
  }
  const names = tool?.args || [];
  positional.forEach((v, i) => {
    const key = names[Math.min(i, names.length - 1)];
    if (!key) fail(`${tool.name} takes no positional arguments`);
    const type = tool.params[key].type;
    if (type === 'array') (params[key] ||= []).push(item(tool.params[key], v));
    else if (i >= names.length) fail(`Too many arguments for ${tool.name}`);
    else params[key] = type === 'number' ? Number(v) : v;
  });
  return { params, json, quiet };
}

function fail(msg, code = 1) { console.error(msg); process.exit(code); }
/** One value of an array option, typed from the schema: numbers as numbers, objects as JSON ('{"match":"…","text":"…"}'). */
function item(spec, v) {
  const type = spec.items?.type;
  if (type === 'number') return Number(v);
  if (type !== 'object') return v;
  try { return JSON.parse(v); } catch { fail(`Each value of this option must be JSON, like '{"match":"…","text":"…"}'. Got: ${v}`); }
}

async function main() {
  if (cmd === 'help' && rest[0]) { const t = TOOL.get(rest[0]); return t ? console.log(toolHelp(t)) : fail(`No tool "${rest[0]}". Run: tabharbor help`); }
  if (TOOL.has(cmd) && (rest.includes('--help') || rest.includes('-h'))) return console.log(toolHelp(TOOL.get(cmd)));
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') return console.log(HELP);
  if (cmd === '--version' || cmd === 'version') return console.log(pkg.version);
  if (cmd === 'daemon') return (await import('../src/daemon.js')).runDaemon({ selftest: rest.includes('--selftest') });
  if (cmd === 'keeper') return (await import('../src/keeper.js')).runKeeper();
  if (cmd === 'mcp') return (await import('../src/mcp.js')).runMcp(pkg.version, rest.includes('--tools') ? rest[rest.indexOf('--tools') + 1] : undefined);
  if (cmd === 'doctor') return doctor();
  if (cmd === 'problems') return console.log(fs.existsSync(PROBLEMS_FILE) ? fs.readFileSync(PROBLEMS_FILE, 'utf8') : 'no problems reported');
  if (cmd === 'stats') return console.log(Audit.stats(AUDIT_FILE));
  if (cmd === 'log') {
    const opt = (flag) => (rest.includes(flag) ? rest[rest.indexOf(flag) + 1] : undefined);
    return console.log(Audit.read(AUDIT_FILE, { n: Number(opt('-n')) || 50, task: opt('--task') }));
  }

  if (cmd === 'status' || cmd === 'stop' || cmd === 'evict' || cmd === 'upgrade') {
    const c = await Client.connect(false).catch(() => null);
    if (!c) return console.log('daemon: not running (it starts automatically on first use)');
    const r = await c.call(cmd, { force: rest.includes('--force'), match: rest[0] });
    c.close();
    if (cmd === 'status' && !rest.includes('--json')) return printStatus(r);
    return console.log(JSON.stringify(r, null, 2));
  }

  const tool = TOOL.get(cmd);
  if (!tool) fail(`Unknown command "${cmd}". Run: tabharbor help`);
  const { params, json, quiet } = parseArgs(tool, rest);
  if (cmd === 'acquire') params.detached = true;      // a CLI call is too short-lived to tie the lease to
  else params.lease ||= process.env.TABHARBOR_LEASE;
  // The daemon runs elsewhere, so paths given relative to this shell are made absolute here.
  if (cmd === 'screenshot') params.path = path.resolve(params.path || `tabharbor-${Date.now()}.png`);
  else if (params.path && ['pdf', 'download', 'record'].includes(cmd)) params.path = path.resolve(params.path) + (/[\\/]$/.test(params.path) ? path.sep : '');
  if (cmd === 'upload') params.files = (params.files || []).map((f) => path.resolve(f));
  const c = await Client.connect();
  const r = await c.call(cmd, params);
  c.close();
  // Each CLI command is its own process, so the lease id has to travel with every later command.
  const pass = r.lease && `Pass --lease ${r.lease} on every following command, or set TABHARBOR_LEASE=${r.lease}. CLI commands do not remember it; do not acquire again.`;
  if (pass && quiet) console.error(pass);       // stdout stays just the id, for $env:TABHARBOR_LEASE = tabharbor acquire x -q
  console.log(json ? JSON.stringify(r, null, 2) : quiet && r.lease ? r.lease : r.text + (pass ? `\n${pass}` : ''));
}

const dur = (s) => (s < 120 ? `${s}s` : s < 7200 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(1)}h`);

/** A browser's connection in words, from the daemon's own state of it (Browser.state). */
function connection(b) {
  if (b.connected) return `connected${b.keeper ? ` (kept open across restarts by keeper pid ${b.keeper.pid}; connections opened: ${b.keeper.opens})` : ''}`;
  if (b.connecting) return 'connecting now (Chrome may be waiting for its "Allow remote debugging?" prompt to be answered)';
  return b.failed ? `NOT connected: the last attempt, ${dur(Math.round((Date.now() - b.failed.at) / 1000))} ago, failed with ${b.failed.code}: ${b.failed.message}` : 'not connected';
}

function printStatus(s) {
  console.log(`daemon: pid ${s.pid}, up ${s.uptimeSeconds}s`);
  const c = s.code;
  if (c) console.log(`code: ${c.running}${!c.pending ? ' (up to date)' : c.broken ? `, new code ${c.onDisk} does not load (see daemon.log)` : `, new code ${c.onDisk} loads ${c.waiting ? `when this is over: ${c.waiting}` : 'within seconds'}`}`);
  for (const b of s.browsers) console.log(`browser ${b.name}: ${connection(b)}`);
  if (!s.leases.length) return console.log('leases: none');
  for (const l of s.leases) {
    console.log(`lease ${l.id}  task="${l.task}"  browser=${l.browser}  age ${dur(l.ageSeconds)}  idle ${dur(l.idleSeconds)}  ends in ${dur(l.expiresInSeconds)}  held by ${l.bound}`);
    for (const t of l.tabs) console.log(`    ${t.name}  ${t.url}`);
  }
}

async function doctor() {
  const { probe } = await import('../src/browser.js');
  const major = Number(process.versions.node.split('.')[0]);
  console.log(`node ${process.versions.node}  ${major >= 22 ? 'ok' : 'TOO OLD (need 22+)'}`);
  let cfg;
  try { cfg = loadConfig(); console.log(`config ${fs.existsSync(CONFIG_FILE) ? CONFIG_FILE : '(defaults; no config file)'}  ok`); }
  catch (e) { return console.log(`config PROBLEM: ${e.message}`); }
  try { console.log(`chrome ${findChrome(cfg.chromePath)}  ok`); } catch (e) { console.log(`chrome PROBLEM: ${e.message}`); }
  const c = await Client.connect(false).catch(() => null);
  let s = null;
  if (!c) console.log('daemon: not running (it starts automatically on first use)');
  else { s = await c.call('status'); c.close(); console.log(`daemon: running, pid ${s.pid}, ${s.leases.length} lease(s)`); }
  for (const [name, b] of Object.entries(cfg.browsers)) {
    const p = await probe(b), known = s?.browsers.find((x) => x.name === name);
    // What the daemon knows from using the connection comes first: a port that listens is no proof that Chrome lets it in.
    const said = known && (known.connected || known.connecting || known.failed) ? `${connection(known)}; ` : '';
    console.log(`browser ${name}${name === cfg.defaultBrowser ? ' (default)' : ''}: ${said}${p.state === 'listening' ? `Chrome is listening ${p.detail}${said ? '' : '; not connected yet, which only a task (acquire) does: Chrome may then ask the user to Allow it'}` : `${p.state} — ${p.detail}`}`);
  }
  await helpers(s?.clients || [], s?.pid);
  console.log(`state dir ${HOME}   daemon log ${LOG_FILE}   audit log ${AUDIT_FILE}`);
}

/** Every `tabharbor mcp` helper on this machine: which session started it, whether that session still runs, when it
 *  last used the browser, and what it holds. Helpers end with their session; one whose session has gone is listed
 *  as orphaned and can be ended with --prune. */
async function helpers(clients, daemonPid) {
  const procs = processList();
  if (!procs) return console.log('mcp helpers: cannot list processes on this system');
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const mine = procs.filter((p) => /tabharbor(\.js)?["']?\s+mcp\b/i.test(p.cmd) && p.pid !== process.pid);
  const idleHours = rest.includes('--idle-hours') ? Number(rest[rest.indexOf('--idle-hours') + 1]) : null;
  const ago = (ms) => dur(Math.round((Date.now() - ms) / 1000)) + ' ago';
  console.log(`mcp helpers: ${mine.length}`);
  const prune = [];
  for (const p of mine) {
    const parent = byPid.get(p.ppid), conn = clients.find((k) => k.pid === p.pid);
    const orphan = !parent;
    const idle = conn ? Date.now() - (conn.last || conn.since) : Date.now() - p.started;
    const holds = conn?.leases?.length ? `holds ${conn.leases.map((t) => `"${t}"`).join(', ')}` : 'holds no lease';
    console.log(`  pid ${String(p.pid).padEnd(6)} started ${ago(p.started).padEnd(9)} ${String(Math.round(p.mem / 1048576)).padStart(4)} MB  `
      + `session: ${parent ? `${parent.name} pid ${parent.pid}` : `pid ${p.ppid} (exited)`}  `
      + `${conn ? `last call ${conn.last ? ago(conn.last) : 'never'}` : 'no calls recorded by this daemon'}, ${holds}${orphan ? '  ORPHANED' : ''}`);
    if (orphan || (idleHours > 0 && idle > idleHours * 3600000 && !conn?.leases?.length)) prune.push(p);
  }
  if (!rest.includes('--prune')) { if (prune.length) console.log(`  ${prune.length} can be ended: tabharbor doctor --prune`); return; }
  for (const p of prune) { try { process.kill(p.pid); console.log(`  ended helper ${p.pid}`); } catch (e) { console.log(`  could not end ${p.pid}: ${e.code}`); } }
  if (!prune.length) console.log('  nothing to prune');
}

/** [{ pid, ppid, name, cmd, started (ms), mem (bytes) }] for every process, or null. */
function processList() {
  if (process.platform === 'win32') {
    const ps = "Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid=$_.ProcessId; ppid=$_.ParentProcessId; name=$_.Name; cmd=$_.CommandLine; started=[long]($_.CreationDate.ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds; mem=$_.WorkingSetSize } } | ConvertTo-Json -Compress";
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 64 << 20 });
    try { return JSON.parse(r.stdout).map((p) => ({ ...p, cmd: p.cmd || '', mem: Number(p.mem) || 0 })); } catch { return null; }
  }
  const r = spawnSync('ps', ['-eo', 'pid=,ppid=,rss=,etimes=,comm=,args='], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  return r.stdout.trim().split('\n').map((l) => {
    const [pid, ppid, rss, et, name, ...args] = l.trim().split(/\s+/);
    return { pid: +pid, ppid: +ppid, name, cmd: args.join(' '), started: Date.now() - et * 1000, mem: rss * 1024 };
  });
}

main().catch((e) => fail(e.code ? `${e.code}: ${e.message}` : e.stack || String(e)));
