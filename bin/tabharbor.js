#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOLS, TOOL } from '../src/tools.js';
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
  tabharbor doctor                   check Chrome, browsers and the daemon
  tabharbor evict <id-prefix|task>   reclaim a lease by hand and close its tabs
  tabharbor stop [--force]           stop the daemon (refused while tasks are active unless --force)

Agent commands (the same tools the MCP server exposes):
  tabharbor acquire <task> [--browser <name>|isolated] [--owner-pid <pid>] [-q]
  tabharbor <tool> [args] --lease <id>        (or set TABHARBOR_LEASE)

${TOOLS.filter((t) => t.name !== 'acquire').map((t) => `  ${(t.name + ' ' + (t.args || []).map((a) => `<${a}>`).join(' ')).padEnd(26)} ${firstSentence(t.description)}`).join('\n')}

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
    else if (type === 'array') { params[key] = []; while (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) params[key].push(argv[++i]); }
    else { const v = argv[++i]; if (v === undefined) fail(`${a} needs a value`); params[key] = type === 'number' ? Number(v) : v; }
  }
  const names = tool?.args || [];
  positional.forEach((v, i) => {
    const key = names[Math.min(i, names.length - 1)];
    if (!key) fail(`${tool.name} takes no positional arguments`);
    const type = tool.params[key].type;
    if (type === 'array') (params[key] ||= []).push(v);
    else if (i >= names.length) fail(`Too many arguments for ${tool.name}`);
    else params[key] = type === 'number' ? Number(v) : v;
  });
  return { params, json, quiet };
}

function fail(msg, code = 1) { console.error(msg); process.exit(code); }

async function main() {
  if (cmd === 'help' && rest[0]) { const t = TOOL.get(rest[0]); return t ? console.log(toolHelp(t)) : fail(`No tool "${rest[0]}". Run: tabharbor help`); }
  if (TOOL.has(cmd) && (rest.includes('--help') || rest.includes('-h'))) return console.log(toolHelp(TOOL.get(cmd)));
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') return console.log(HELP);
  if (cmd === '--version' || cmd === 'version') return console.log(pkg.version);
  if (cmd === 'daemon') return (await import('../src/daemon.js')).runDaemon();
  if (cmd === 'mcp') return (await import('../src/mcp.js')).runMcp(pkg.version, rest.includes('--tools') ? rest[rest.indexOf('--tools') + 1] : undefined);
  if (cmd === 'doctor') return doctor();
  if (cmd === 'problems') return console.log(fs.existsSync(PROBLEMS_FILE) ? fs.readFileSync(PROBLEMS_FILE, 'utf8') : 'no problems reported');
  if (cmd === 'stats') return console.log(Audit.stats(AUDIT_FILE));
  if (cmd === 'log') {
    const opt = (flag) => (rest.includes(flag) ? rest[rest.indexOf(flag) + 1] : undefined);
    return console.log(Audit.read(AUDIT_FILE, { n: Number(opt('-n')) || 50, task: opt('--task') }));
  }

  if (cmd === 'status' || cmd === 'stop' || cmd === 'evict') {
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

function printStatus(s) {
  console.log(`daemon: pid ${s.pid}, up ${s.uptimeSeconds}s`);
  for (const b of s.browsers) console.log(`browser ${b.name}: ${b.connected ? 'connected' : 'not connected'}`);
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
  for (const [name, b] of Object.entries(cfg.browsers)) {
    const p = await probe(b);
    console.log(`browser ${name}${name === cfg.defaultBrowser ? ' (default)' : ''}: ${p.state} — ${p.detail}`);
  }
  const c = await Client.connect(false).catch(() => null);
  if (!c) console.log('daemon: not running (it starts automatically on first use)');
  else { const s = await c.call('status'); c.close(); console.log(`daemon: running, pid ${s.pid}, ${s.leases.length} lease(s)`); }
  console.log(`state dir ${HOME}   daemon log ${LOG_FILE}   audit log ${AUDIT_FILE}`);
}

main().catch((e) => fail(e.code ? `${e.code}: ${e.message}` : e.stack || String(e)));
