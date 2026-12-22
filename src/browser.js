// Finds, launches and connects to a Chrome. Holds at most ONE browser-level connection per browser, shared by
// every task, and held for it by the keeper (keeper.js) across daemon restarts: that keeps Chrome's "Allow remote
// debugging" prompt to once per browser run instead of once per agent or per upgrade.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Cdp } from './cdp.js';
import { connectViaKeeper } from './keeper.js';
import { Err } from './errors.js';
import { defaultChromeUserDataDir, findChrome } from './config.js';
import { PROBE_URL } from './tabtrack.js';
import { sleep } from './util.js';

const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' });
    const done = (v) => { s.destroy(); resolve(v); };
    s.once('connect', () => done(true)); s.once('error', () => done(false)); s.setTimeout(1500, () => done(false));
  });
}

/** Chrome writes "<port>\n<browser ws path>" here while remote debugging is on. */
function readActivePort(userDataDir) {
  try {
    const [port, wsPath] = fs.readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
    return Number(port) ? { port: Number(port), wsPath: wsPath || '/devtools/browser' } : null;
  } catch { return null; }
}

/** True when some Chrome process currently owns this user data dir. */
function profileInUse(userDataDir) {
  if (process.platform === 'win32') {
    const lock = path.join(userDataDir, 'lockfile');
    if (!fs.existsSync(lock)) return false;
    try { fs.closeSync(fs.openSync(lock, 'r+')); return false; } catch { return true; }  // Chrome holds it open exclusively
  }
  try {
    const pid = Number(fs.readlinkSync(path.join(userDataDir, 'SingletonLock')).split('-').pop());
    process.kill(pid, 0); return true;
  } catch { return false; }
}

/** Describe a configured browser without connecting to it (so it never triggers Chrome's Allow prompt). A port that
 *  listens does not mean Chrome will let us in: whether it did is known only from Browser.state(). */
export async function probe(cfg) {
  if (cfg.endpoint) return { state: 'endpoint', detail: cfg.endpoint };
  const active = cfg.userDataDir && readActivePort(cfg.userDataDir);
  if (active && await portOpen(active.port)) return { state: 'listening', detail: `on port ${active.port}` };
  if (cfg.port && await portOpen(cfg.port)) return { state: 'listening', detail: `on port ${cfg.port}` };
  if (!cfg.userDataDir) return { state: 'down', detail: `nothing listening on port ${cfg.port}` };
  const isDefault = samePath(cfg.userDataDir, defaultChromeUserDataDir());
  if (profileInUse(cfg.userDataDir)) return { state: 'blocked', detail: 'Chrome is running on this profile without remote debugging' + (isDefault ? ' (enable it at chrome://inspect/#remote-debugging)' : ' (close it; it will be relaunched with debugging)') };
  return isDefault ? { state: 'down', detail: 'Chrome is not running (start it and enable chrome://inspect/#remote-debugging)' }
    : { state: 'launchable', detail: 'not running; will be launched on first use' };
}

export class Browser {
  #connecting = null; #failed = null;
  cdp = null;
  isolated = false;

  /** @param {string} name @param {object} cfg browser entry from config @param {object} globalCfg */
  constructor(name, cfg, globalCfg) { this.name = name; this.cfg = cfg; this.globalCfg = globalCfg; }

  /** Concurrent callers share one attempt, so a profile can never be launched or attached twice at once. */
  ensure() {
    if (this.cdp && !this.cdp.closed) return Promise.resolve(this.cdp);
    this.#connecting ||= this.#connect().then((cdp) => { this.#failed = null; return cdp; }, (e) => { this.#failed = { at: Date.now(), code: e.code || 'internal', message: e.message }; throw e; })
      .finally(() => { this.#connecting = null; });
    return this.#connecting;
  }
  /** Whether Tabharbor is connected to it, and if not, how the last attempt ended: what acquire reports and what
   *  doctor shows are this one thing. */
  state() { const connected = !!this.cdp && !this.cdp.closed; return { name: this.name, connected, connecting: !!this.#connecting, failed: connected ? null : this.#failed, keeper: (connected && this.cdp.keeper) || null }; }

  async #connect() {
    const wsUrl = await this.#endpoint();
    // The isolated browser closes with the daemon anyway, so only shared ones go through the keeper. If the keeper
    // cannot start, a direct connection still works; it just does not outlive this daemon.
    const cdp = this.isolated ? await Cdp.connect(wsUrl)
      : await connectViaKeeper(wsUrl).catch((e) => (e.code === 'keeper_unavailable' ? Cdp.connect(wsUrl) : Promise.reject(e)));
    cdp.defaultTimeoutMs = (Number(this.globalCfg.commandTimeoutSeconds) || 30) * 1000;
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    this.cdp = cdp; this.wsUrl = wsUrl;
    return cdp;
  }

  async #endpoint() {
    const { cfg } = this;
    if (cfg.endpoint) return cfg.endpoint;
    const active = cfg.userDataDir && readActivePort(cfg.userDataDir);
    if (active && await portOpen(active.port)) return `ws://127.0.0.1:${active.port}${active.wsPath}`;
    if (cfg.port && await portOpen(cfg.port)) return await this.#wsFromPort(cfg.port);
    if (!cfg.userDataDir || cfg.launch === false) throw new Err('browser_not_running', `Browser "${this.name}" is not reachable${cfg.port ? ` on port ${cfg.port}` : ''} and is not configured to be launched.`);
    return this.#launch();
  }

  async #wsFromPort(port) {
    try { return (await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) })).json()).webSocketDebuggerUrl; }
    catch { return `ws://127.0.0.1:${port}/devtools/browser`; }   // Chrome's opt-in debugging mode serves no HTTP endpoints
  }

  async #launch() {
    const { cfg } = this;
    const dir = cfg.userDataDir;
    if (profileInUse(dir)) {
      throw new Err('profile_in_use', `Chrome is already running on "${dir}" without remote debugging, so browser "${this.name}" cannot be attached and will not be launched a second time. `
        + (samePath(dir, defaultChromeUserDataDir())
          ? 'In that Chrome open chrome://inspect/#remote-debugging and turn on "Allow remote debugging for this browser instance", then retry.'
          : 'Close that Chrome window and retry; it will be started with debugging enabled.'));
    }
    if (samePath(dir, defaultChromeUserDataDir())) {
      throw new Err('browser_not_running', `Your main Chrome is not running. Chrome refuses a debugging port on its default profile, so start Chrome yourself, open chrome://inspect/#remote-debugging, enable remote debugging, then retry.`);
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.rmSync(path.join(dir, 'DevToolsActivePort'), { force: true });
    const args = [`--user-data-dir=${dir}`, `--remote-debugging-port=${cfg.port || 0}`, '--no-first-run', '--no-default-browser-check'];
    if (cfg.profileDirectory) args.push(`--profile-directory=${cfg.profileDirectory}`);
    // HttpsFirstBalancedModeAutoEnable: Chrome now tries https first for every http:// address and, when that fails,
    // shows a "not secure" warning in place of the page (reported as net::ERR_BLOCKED_BY_CLIENT). The isolated browser
    // holds no logins, so there plain http pages simply load. The user's own Chrome is left as they set it.
    if (this.isolated) args.push('--disable-extensions', '--disable-sync', '--no-default-browser-check', '--disable-features=Translate,HttpsFirstBalancedModeAutoEnable');
    // When the isolated session routes through a capture proxy (e.g. Caido), its MITM CA is not in Chrome's store;
    // this throwaway browser accepts it rather than failing every HTTPS page. Never used for the user's real Chrome.
    if (this.isolated && (this.proxyMode || this.globalCfg.isolated?.proxy)) args.push('--ignore-certificate-errors');
    if (this.isolated && this.globalCfg.isolated.headless) args.push('--headless=new', '--window-size=1280,900');
    args.push(...(cfg.args || []), 'about:blank');
    // The shared browser is the user's: it is detached so it outlives this daemon. Only the isolated one is ours.
    this.process = spawn(findChrome(this.globalCfg.chromePath), args, { detached: !this.isolated, stdio: 'ignore' });
    this.process.on('error', () => {});
    if (!this.isolated) this.process.unref();
    for (let i = 0; i < 300; i++) {   // a large real profile can take well over 20 s to come up cold
      await sleep(200);
      const active = readActivePort(dir);
      if (active && await portOpen(active.port)) return `ws://127.0.0.1:${active.port}${active.wsPath}`;
    }
    throw new Err('launch_failed', `Chrome for "${this.name}" did not open a debugging port within 60s.`);
  }

  // ---- profiles inside one Chrome ---------------------------------------------------------------------------
  // One Chrome process serves every profile of its user data dir, and one connection sees all their tabs. Chrome
  // only lets the protocol create tabs in the profile it started with; other profiles are reached through
  // Chrome's own launcher (see openInProfile).

  /** Profiles Chrome knows in this user data dir: [{ folder: "Profile 4", name: "Vera" }]. */
  profiles() {
    try {
      const cache = JSON.parse(fs.readFileSync(path.join(this.cfg.userDataDir, 'Local State'), 'utf8')).profile.info_cache;
      return Object.entries(cache).map(([folder, v]) => ({ folder, name: v.name || folder }));
    } catch { return []; }
  }

  /** Folder for a profile given by display name or folder name. Unknown or ambiguous names are an error. */
  resolveProfile(wanted) {
    const all = this.profiles(), w = String(wanted).toLowerCase();
    const hits = all.filter((p) => p.folder.toLowerCase() === w || p.name.toLowerCase() === w);
    if (hits.length !== 1) throw new Err('unknown_profile', `${hits.length ? 'More than one profile is' : 'No profile is'} called "${wanted}" in browser "${this.name}". Profiles: ${all.map((p) => `${p.name} (${p.folder})`).join(', ') || 'none found'}`);
    return hits[0].folder;
  }

  // Which Chrome context is which profile. Learned per connection, because context ids change when Chrome restarts.
  #contexts = new Map(); #contextsFor = null;
  contextMap(cdp) { if (this.#contextsFor !== cdp) { this.#contexts = new Map(); this.#contextsFor = cdp; } return this.#contexts; }

  /** Profile folder a tab is in, or null if it cannot be told. */
  async profileOfTarget(cdp, targetId) {
    const map = this.contextMap(cdp);
    const ctx = (await cdp.send('Target.getTargetInfo', { targetId })).targetInfo.browserContextId;
    if (!map.has(ctx)) await this.#identifyCurrent(cdp);
    return map.get(ctx) ?? null;
  }

  /** Ask Chrome which profile new tabs currently land in: a chrome://version tab reports its own profile path. */
  async #identifyCurrent(cdp) {
    const { targetId } = await cdp.send('Target.createTarget', { url: PROBE_URL, background: true });
    try {
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
      let value = '';
      for (let i = 0; i < 20 && !value; i++) {
        await sleep(150);
        value = (await cdp.send('Runtime.evaluate', { expression: 'document.getElementById("profile_path")?.textContent || ""', returnByValue: true }, sessionId).catch(() => null))?.result?.value || '';
      }
      const ctx = (await cdp.send('Target.getTargetInfo', { targetId })).targetInfo.browserContextId;
      if (value.trim()) this.contextMap(cdp).set(ctx, path.basename(value.trim()));
    } finally { cdp.send('Target.closeTarget', { targetId }).catch(() => {}); }
  }

  /** A function naming the profile of each given context. Contexts not learned yet are worked out where it is
   *  certain: the profile new tabs land in is asked of Chrome, and if exactly one context and exactly one open
   *  profile (Local State's last_active_profiles) are still unaccounted for, they are the same. Otherwise "?". */
  async profileNamer(cdp, contexts) {
    let state = {}; try { state = JSON.parse(fs.readFileSync(path.join(this.cfg.userDataDir, 'Local State'), 'utf8')).profile || {}; } catch {}   // a new profile has none yet
    const names = Object.fromEntries(Object.entries(state.info_cache || {}).map(([folder, v]) => [folder, v.name || folder]));
    if (Object.keys(names).length < 2) return () => '';          // one profile: nothing to tell apart
    const map = this.contextMap(cdp), unique = [...new Set(contexts)];
    if (unique.some((c) => !map.has(c))) await this.#identifyCurrent(cdp).catch(() => {});
    const unknown = unique.filter((c) => !map.has(c));
    const unclaimed = (state.last_active_profiles || []).filter((f) => ![...map.values()].includes(f));
    const guess = unknown.length === 1 && unclaimed.length === 1 ? { [unknown[0]]: unclaimed[0] } : {};
    return (ctx) => { const f = map.get(ctx) ?? guess[ctx]; return f ? names[f] || f : '?'; };
  }
  /** Facts about a profile that explain where a download or a page load went. Its enabled extensions that can take a
   *  download (the downloads permission: download managers such
   *  as IDM) or stop a request (webRequest / declarativeNetRequest: ad blockers, some download managers), by name.
   *  Read from the profile's own files, so a vanished download or load can be put down to a named cause. Read-only;
   *  cached until those files change. Also Chrome's download folder (downloadDir, null = the default). null when the
   *  browser has no profile on disk (an endpoint). */
  #ext = new Map();
  extensions(folder) {
    if (this.isolated || !this.cfg.userDataDir) return this.isolated ? { downloads: [], blocking: [] } : null;
    const dir = path.join(this.cfg.userDataDir, folder || this.cfg.profileDirectory || 'Default');
    const files = ['Secure Preferences', 'Preferences'].map((f) => path.join(dir, f));
    const stamp = files.map((f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } }).join();
    const hit = this.#ext.get(dir);
    if (hit?.stamp === stamp) return hit.value;
    const settings = {};
    let downloadDir = null;
    for (const f of files) {
      try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); Object.assign(settings, j.extensions?.settings); downloadDir ||= j.download?.default_directory || null; } catch {}
    }
    const value = { downloads: [], blocking: [], downloadDir };
    for (const [id, e] of Object.entries(settings)) {
      if (!e?.manifest || e.disable_reasons?.length || e.state === 0 || e.location === 5) continue;   // 5: component
      const api = e.active_permissions?.api || e.manifest.permissions || [];
      const name = extensionName(path.join(dir, 'Extensions'), id, e);
      if (api.includes('downloads')) value.downloads.push(name);
      if (api.includes('webRequest') || api.includes('declarativeNetRequest')) value.blocking.push(name);
    }
    this.#ext.set(dir, { stamp, value });
    return value;
  }

  /** Ask the running Chrome to open `url` in a given profile. It appears as a new tab in that profile's window. */
  openInProfile(folder, url) {
    const child = spawn(findChrome(this.globalCfg.chromePath), [`--user-data-dir=${this.cfg.userDataDir}`, `--profile-directory=${folder}`, url], { detached: true, stdio: 'ignore' });
    child.on('error', () => {}); child.unref();
  }

  /** keep: leave the connection with the keeper for the next daemon (a handover); otherwise it is closed. */
  disconnect(keep = false) { this.cdp?.close(keep); this.cdp = null; }
}

/** A throwaway Chrome with an empty temp profile. Each lease gets its own incognito-style context inside it. */
export class IsolatedBrowser extends Browser {
  isolated = true;
  constructor(globalCfg, proxyMode = false) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabharbor-iso-'));
    super('isolated', { userDataDir: dir, args: globalCfg.isolated?.args || [] }, globalCfg);
    this.proxyMode = proxyMode;   // launched to ignore cert errors, so a capture proxy's MITM works
  }
  async destroy() {
    const dir = this.cfg.userDataDir;
    const exited = this.process && this.process.exitCode === null ? new Promise((r) => this.process.once('exit', r)) : null;
    try { await this.cdp?.send('Browser.close', {}, undefined, 3000); } catch {}
    this.disconnect();
    // Chrome keeps its profile files open until it has fully exited, so wait for that before deleting them.
    if (exited && !await Promise.race([exited.then(() => true), sleep(5000).then(() => false)])) { try { this.process.kill(); } catch {} await Promise.race([exited, sleep(3000)]); }
    await removeDir(dir);
  }
}

/** Isolated profiles a daemon could not delete (Windows can hold files a while after Chrome exits) are swept at the
 *  next start. Only ones untouched for an hour and not locked by a running Chrome, so a live session is never hit. */
export function sweepStaleIsolated() {
  let names = []; try { names = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('tabharbor-iso-')); } catch {}
  for (const n of names) {
    const dir = path.join(os.tmpdir(), n);
    try { if (Date.now() - fs.statSync(dir).mtimeMs > 3600000 && !profileInUse(dir)) removeDir(dir); } catch {}
  }
}

/** Shut down a leftover isolated Chrome from a daemon that died, identified by its own temp profile dir. */
export async function reapIsolated(dir) {
  if (!path.basename(dir).startsWith('tabharbor-iso-')) return;
  const active = readActivePort(dir);
  if (active && await portOpen(active.port)) {
    try { const cdp = await Cdp.connect(`ws://127.0.0.1:${active.port}${active.wsPath}`, 3000); await cdp.send('Browser.close', {}, undefined, 3000).catch(() => {}); cdp.close(); } catch {}
  }
  await removeDir(dir);
}

/** An extension's display name. Store extensions often name themselves "__MSG_key__", resolved from their locale files. */
function extensionName(extDir, id, e) {
  const raw = String(e.manifest.name || id);
  const key = /^__MSG_(.+)__$/.exec(raw)?.[1];
  if (!key) return raw;
  try {
    const base = path.isAbsolute(e.path || '') ? e.path : path.join(extDir, e.path || id);
    const msgs = JSON.parse(fs.readFileSync(path.join(base, '_locales', e.manifest.default_locale || 'en', 'messages.json'), 'utf8'));
    return Object.entries(msgs).find(([k]) => k.toLowerCase() === key.toLowerCase())?.[1]?.message || raw;
  } catch { return raw; }
}

async function removeDir(dir) {
  for (let i = 0; i < 60; i++) {   // Chrome releases its files a moment after exiting (up to ~15 s on Windows)
    try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch { await sleep(250); }
  }
}
