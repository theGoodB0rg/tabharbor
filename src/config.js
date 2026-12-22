// Paths and user configuration. Everything has a working default; a config file is optional.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Err } from './errors.js';

export const NAME = 'tabharbor';
export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BIN = path.join(ROOT, 'bin', 'tabharbor.js');
export const HOME = process.env.TABHARBOR_HOME || path.join(os.homedir(), '.tabharbor');
export const CONFIG_FILE = path.join(HOME, 'config.json');
export const JOURNAL_FILE = path.join(HOME, 'journal.json');
export const LOG_FILE = path.join(HOME, 'daemon.log');
export const AUDIT_FILE = path.join(HOME, 'audit.log');
export const PROBLEMS_FILE = path.join(HOME, 'problems.md');
export const HANDOVER_FILE = path.join(HOME, 'handover.json');   // leases and tabs passed from a daemon to its successor
export const TAGS_FILE = path.join(HOME, 'tags.json');         // named tags on tabs, kept across leases and restarts
// A named pipe / unix socket: reachable only by local processes of this user, never by a web page.
const pipeId = process.env.TABHARBOR_HOME ? '-' + Buffer.from(HOME).toString('hex').slice(-16) : '';
export const PIPE = process.platform === 'win32' ? `\\\\.\\pipe\\${NAME}-${os.userInfo().username}${pipeId}` : path.join(HOME, 'daemon.sock');
// keeper.js. TABHARBOR_KEEPER lets a trial daemon (its own TABHARBOR_HOME, code from a worktree) work in the real browser
// over the connection the running daemon already has, so Chrome does not ask the user to Allow another one.
export const KEEPER_PIPE = process.env.TABHARBOR_KEEPER || (process.platform === 'win32' ? `${PIPE}-keeper` : path.join(HOME, 'keeper.sock'));

export function defaultChromeUserDataDir() {
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'User Data');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome');
  return path.join(os.homedir(), '.config', 'google-chrome');
}

export function findChrome(configured) {
  const candidates = configured ? [configured] : process.platform === 'win32'
    ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean).map((d) => path.join(d, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    : process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
      : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  const found = candidates.find((c) => fs.existsSync(c));
  if (!found) throw new Err('chrome_not_found', `Chrome executable not found. Set "chromePath" in ${CONFIG_FILE}.`);
  return found;
}

const DEFAULTS = {
  defaultBrowser: 'default',
  browsers: { default: { userDataDir: defaultChromeUserDataDir() } },
  chromePath: null,
  leaseTtlMinutes: 15,     // a lease nobody has used for this long is reclaimed
  maxLeaseTtlMinutes: 60,  // the most idle time an agent may ask for on acquire (ttlMinutes is clamped to it)
  maxLeaseHours: 8,        // every lease ends this long after it began, however active; the agent acquires again
  disconnectIdleMinutes: 0, // drop the connection to a shared browser after no lease has used it this long (0 = keep it).
                           // With Chrome's opt-in debugging, reconnecting shows its "Allow" prompt again.
  maxTabsPerLease: 10,
  commandTimeoutSeconds: 30, // how long Chrome may take to answer one command before the call reports page_busy or
                           // outcome_unknown (a busy or hung page). An answer that arrives later is passed on as a note.
  loadWaitSeconds: 10,     // the longest navigate / tab_open wait for a page. Most return far sooner: on the load event,
                           // or once the document is parsed and the network has been quiet for 500 ms (mail apps
                           // and Drive never finish loading, so waiting for the load event cost them 30 s each).
  maxDownloadMB: 500,      // largest file the download tool will save
  notifyOnHandoff: true,   // a desktop notification when a task hands a tab to the user (Windows)
  handoffMaxMinutes: 60,   // a lease waiting on the user is not reclaimed for idleness for up to this long
  ffmpegPath: null,        // for the record tool; default: ffmpeg on PATH
  pythonPath: null,        // for the overlay tool; default: python on PATH
  overlayInRecordings: false, // may the overlay note appear in screen recordings, screenshots and screen sharing.
                           // Off: only the user sees it, on their own screen (Windows 10 2004 and later).
  isolated: { headless: true, proxy: null, proxyBypassList: null },
                           // proxy: default upstream proxy for isolated contexts, e.g. "127.0.0.1:8080" (Caido) so an
                           // agent's browser traffic is captured/replayable/scope-checked. Isolated only; the user's
                           // real browser is never rerouted. When set, the isolated Chrome ignores cert errors so the
                           // proxy's MITM CA is accepted (it is a throwaway session).
                           // proxyBypassList: Chrome proxy bypass rules; set "<-loopback>" to also proxy localhost
                           // (needed to capture traffic to a local app under test). Default: Chrome's default (bypass loopback).
  blockedSites: [],        // hosts agents may never open, take over or act on, e.g. "mybank.com"
  allowTakeover: true,     // may agents take over tabs that are already open (tab_take)
  allowFileUrls: true,     // may agents open file:// pages
  allowBrowserPages: false, // may agents open chrome:// and extension pages
  showSecretHeaders: false, // show Cookie/Authorization header values in the network tool
};

/** A config with every setting present: the user's values over the defaults. */
export function withDefaults(user = {}) { return { ...DEFAULTS, ...user, isolated: { ...DEFAULTS.isolated, ...user.isolated } }; }

export function loadConfig() {
  let user = {};
  if (fs.existsSync(CONFIG_FILE)) {
    try { user = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); }
    catch (e) { throw new Err('bad_config', `${CONFIG_FILE} is not valid JSON: ${e.message}`); }
  }
  const cfg = withDefaults(user);
  if (cfg.browsers.isolated) throw new Err('bad_config', '"isolated" is a reserved browser name.');
  for (const k of ['leaseTtlMinutes', 'maxLeaseTtlMinutes', 'maxLeaseHours', 'maxTabsPerLease', 'maxDownloadMB', 'commandTimeoutSeconds', 'loadWaitSeconds', 'handoffMaxMinutes']) {
    if (!(Number(cfg[k]) > 0)) throw new Err('bad_config', `"${k}" must be a positive number.`);
  }
  if (!cfg.browsers[cfg.defaultBrowser]) throw new Err('bad_config', `defaultBrowser "${cfg.defaultBrowser}" is not defined under "browsers".`);
  // Two entries that could launch Chrome on the same profile would race each other, so that is rejected up front.
  const seen = new Map();
  for (const [name, b] of Object.entries(cfg.browsers)) {
    if (!b.userDataDir && !b.port && !b.endpoint) throw new Err('bad_config', `Browser "${name}" needs userDataDir, port, or endpoint.`);
    if (!b.userDataDir) continue;
    const key = path.resolve(b.userDataDir).toLowerCase();
    if (seen.has(key)) throw new Err('bad_config', `Browsers "${seen.get(key)}" and "${name}" use the same userDataDir. One Chrome process serves a whole user data dir, so define it once.`);
    seen.set(key, name);
  }
  return cfg;
}
