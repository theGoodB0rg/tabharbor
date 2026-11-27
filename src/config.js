// Paths and user configuration. Everything has a working default; a config file is optional.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Err } from './errors.js';

export const NAME = 'tabharbor';
export const HOME = process.env.TABHARBOR_HOME || path.join(os.homedir(), '.tabharbor');
export const CONFIG_FILE = path.join(HOME, 'config.json');
export const JOURNAL_FILE = path.join(HOME, 'journal.json');
export const LOG_FILE = path.join(HOME, 'daemon.log');
export const AUDIT_FILE = path.join(HOME, 'audit.log');
export const PROBLEMS_FILE = path.join(HOME, 'problems.md');
// A named pipe / unix socket: reachable only by local processes of this user, never by a web page.
const pipeId = process.env.TABHARBOR_HOME ? '-' + Buffer.from(HOME).toString('hex').slice(-16) : '';
export const PIPE = process.platform === 'win32' ? `\\\\.\\pipe\\${NAME}-${os.userInfo().username}${pipeId}` : path.join(HOME, 'daemon.sock');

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
  maxTabsPerLease: 10,
  isolated: { headless: true },
  blockedSites: [],        // hosts agents may never open, take over or act on, e.g. "mybank.com"
  allowTakeover: true,     // may agents take over tabs that are already open (tab_take)
  allowFileUrls: true,     // may agents open file:// pages
  allowBrowserPages: false, // may agents open chrome:// and extension pages
  showSecretHeaders: false, // show Cookie/Authorization header values in the network tool
};

export function loadConfig() {
  let user = {};
  if (fs.existsSync(CONFIG_FILE)) {
    try { user = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); }
    catch (e) { throw new Err('bad_config', `${CONFIG_FILE} is not valid JSON: ${e.message}`); }
  }
  const cfg = { ...DEFAULTS, ...user, isolated: { ...DEFAULTS.isolated, ...user.isolated } };
  if (cfg.browsers.isolated) throw new Err('bad_config', '"isolated" is a reserved browser name.');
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
