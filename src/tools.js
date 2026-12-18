// The single definition of what an agent can do. The MCP server and the CLI are both generated from this table,
// so the two interfaces cannot drift apart.
import fs from 'node:fs';
import { Err } from './errors.js';
import { checkArgs, checkScope, checkUrl, outputPath, rateWait } from './policy.js';
import { Audit, imageTokens } from './audit.js';
import { toText } from './format.js';
import * as extras from './extras.js';
import { download, saveIfFile } from './download.js';
import { handoff } from './handoff.js';
import { record } from './record.js';
import { overlay } from './overlay.js';
import { watch } from './watch.js';
import { AUDIT_FILE, PROBLEMS_FILE } from './config.js';
import { explainWrite } from './writeguard.js';

const S = { type: 'string' }, N = { type: 'number' }, B = { type: 'boolean' };
const LEASE = { lease: { ...S, description: 'Lease id. Optional if you hold exactly one.' } };
const TAB = { tab: { ...S, description: 'Your tab (t1, t2…). Default: current.' } };
const TARGET = { ...S, description: 'Snapshot ref (e12) or selector: CSS, text=Save, button:has-text("Save"), "form >> nth=1"; into a frame of the same site: "iframe[title=Pay] >> #card".' };

// `args` = positional order for the CLI. `on: 'tab'` handlers receive (tab, params); `on: 'lease'` receive (broker, lease, params).
// `pins(params)`: true when the call leaves state on the tab's session that a daemon restart would drop, so restarts
// wait for that tab to close. `queue: false`: runs beside the tab's other calls instead of after them (a long wait
// that only reads). `interruptible`: a restart may answer it with "retry"; the client repeats it on the new daemon.
const PINS = (p) => !(p.reset || p.clear || p.remove || p.offline === false);
export const TOOLS = [
  { name: 'acquire', on: 'broker', args: ['task'], required: ['task'],
    description: 'Start a browser task. Returns a lease that owns its own tabs. Default is the user\'s logged-in Chrome; browser "isolated" gives a clean one. Always release when done.',
    params: { task: { ...S, description: 'Short name of what you are doing, e.g. "check-gmail".' }, browser: { ...S, description: 'Browser name or "isolated".' }, profile: { ...S, description: 'Chrome profile by name (e.g. "Vera"). Default: the main one.' }, ttlMinutes: { ...N, description: 'Idle minutes before reclaim (default 15, capped by the machine\'s config).' }, ownerPid: { ...N, description: 'CLI use: reclaim the lease when this process exits.' }, allowedSites: { type: 'array', items: S, description: 'Confine this task to these hosts (and subdomains), e.g. a bounty scope. Anything else is refused.' }, rateLimitPerMin: { ...N, description: 'Cap this task\'s navigations and requests to N per minute.' }, header: { ...S, description: 'Add this header to the task\'s requests, as "Name: value" (e.g. a program-required identifier); only to allowedSites hosts when those are given.' }, proxy: { ...S, description: 'Isolated browser only: route this task\'s traffic through a capture proxy as "host:port" (e.g. Caido "127.0.0.1:8080"), so every request is recorded and replayable. "none" disables the configured default. Never allowed on the user\'s real Chrome.' } } },
  { name: 'release', on: 'lease', description: 'Finish the task: closes every tab this lease opened and frees it. When the result is a tab for the user, pass keep to leave it open for them instead of holding the lease. A tab still handed to the user (handoff) is always left open.',
    params: { keep: { type: 'array', items: S, description: 'Your tabs (t1, t2…) to hand to the user: left open, owned by no task.' } },
    run: async (broker, lease, p) => {
      const { kept, moved, left, closed } = await broker.release(lease.id, 'released', [...new Set([].concat(p.keep || []))]);
      // Taken-over tabs are not closed, and saying "all closed" of them sent an agent back to check.
      const took = left.length ? `; taken-over tabs left open as they were: ${left.join(', ')}` : '';
      return (kept.length ? `released; left open for the user: ${kept.join(', ')}${took}; every other tab of this lease is closed`
        : left.length ? `released${took}; ${closed ? `the ${closed} tab(s) this lease opened are closed` : 'this lease had opened no tabs of its own'}` : 'released; all tabs of this lease are closed')
        + (moved.length ? `\nTaken-over tabs left on a different page than the user had: ${moved.join('; ')}.` : '');
    } },

  { name: 'tab_open', on: 'lease', args: ['url'], description: 'Open a new tab owned by your lease (in the background, without taking window focus) and make it current.', params: { url: S },
    run: async (broker, lease, p) => { const r = await broker.openTab(lease, p.url); return `opened ${r.name}\n${r.text}`; } },
  { name: 'tab_list', on: 'lease', description: 'List the tabs of your lease. Other tasks\' tabs and the user\'s own tabs are never visible.', params: {},
    run: async (broker, lease) => [...lease.tabs].map(([n, t]) => `${n === lease.current ? '→' : ' '} ${n}  ${t.title || ''}  ${t.url}`).join('\n') || 'no open tabs' },
  { name: 'tab_select', on: 'lease', args: ['tab'], required: ['tab'], description: 'Make another tab of your lease the current one.', params: { tab: S },
    run: async (broker, lease, p) => { const t = broker.tab(lease, p.tab); lease.current = [...lease.tabs].find(([, x]) => x === t)[0]; return `current tab is ${lease.current}`; } },
  { name: 'tab_close', on: 'lease', args: ['tab'], description: 'Close one tab of your lease (default: the current one).', params: { tab: S },
    run: (broker, lease, p) => broker.closeTab(lease, p.tab) },
  { name: 'tabs_all', on: 'lease', description: 'List every tab open in the browser by window, with who holds each, its tags, which tab each window shows and which one the user is in now, and when each was opened or navigated. Read-only. Use it for "the tab I am on", "the tab I just opened", or a tab to take over.',
    params: { changes: { ...B, description: 'Also list tabs opened, closed and navigated since your previous tabs_all.' } }, run: (broker, lease, p) => broker.tabsAll(lease, p) },
  { name: 'tab_tag', on: 'lease', args: ['tag', 'tab'], required: ['tag'],
    description: 'Put a lasting name on a tab, e.g. "goodnovel-contract", so you or a later task can find that exact tab again after it navigates, moves window, or changes lease. A closed tagged tab is reported as closed, with its last URL; the tag never moves to another tab by itself.',
    params: { tag: S, tab: { ...S, description: 'Your tab (t1…), or any open tab by tabs_all id, tag, or a unique part of its URL or title. Default: your current tab.' }, remove: { ...B, description: 'Take the tag off.' } },
    run: (broker, lease, p) => broker.tagTab(lease, p.tag, p.tab, p.remove) },
  { name: 'tab_take', on: 'lease', args: ['match'], required: ['match'],
    description: 'Take over a tab that is already open (for example one the user has open) instead of opening a new one. Only do this when the user asked for it or it clearly serves the task. A tab another task is using is refused unless steal is true. Taken-over tabs are left open when you release.',
    params: { match: { ...S, description: 'Tab id or tag from tabs_all, or a unique part of its URL or title.' }, steal: { ...B, description: 'Also take a tab another task is currently using (interrupts that task).' } }, aliases: { id: 'match', tab: 'match' },
    run: (broker, lease, p) => broker.adoptTab(lease, p.match, p.steal) },
  { name: 'report_problem', on: 'broker', args: ['what'], required: ['what'],
    description: 'Record that this browser tool itself misbehaved (hang, wrong tab, wrong result, confusing error, missing capability). Not for website errors.',
    params: { what: { ...S, description: 'What you did and what went wrong, with the exact error text if any.' }, expected: { ...S, description: 'What you expected instead.' }, ...LEASE } },
  { name: 'activity', on: 'broker', description: 'See which other tasks are using the browser right now, what tabs they have, and what they recently did. Check this before changing shared state on a site (settings, drafts, carts) that another task may also be using.',
    params: { limit: { ...N, description: 'How many recent actions to show (default 25).' }, ...LEASE } },

  { name: 'navigate', on: 'tab', args: ['url'], required: ['url'], description: 'Load a URL in your tab. A file is saved, and the result says where; a PDF, audio or video file is then also shown in the tab from that copy.', params: { url: S }, run: async (t, p, cfg, lease) => (await saveIfFile(t, p.url, cfg, lease)) ?? t.navigate(p.url) },
  { name: 'back', on: 'tab', description: 'Go back in history.', params: {}, run: (t) => t.history(-1) },
  { name: 'forward', on: 'tab', description: 'Go forward in history.', params: {}, run: (t) => t.history(1) },
  { name: 'reload', on: 'tab', description: 'Reload the page.', params: {}, run: (t) => t.reload() },
  { name: 'snapshot', on: 'tab', description: 'Read the page as an accessibility tree; interactive elements carry refs like [ref=e12] for click/fill. Prefer over screenshots.',
    params: { interactive: { ...B, description: 'Only interactive elements (much shorter).' }, selectors: { ...B, description: 'Verbose: also give a CSS selector for every interactive element.' }, within: { ...S, description: 'A CSS selector: read only that region of the page (far fewer tokens).' }, changes: { ...B, description: 'Only lines new since this tab\'s previous snapshot, e.g. to see what an action did.' }, maxChars: N }, run: (t, p) => t.snapshot(p) },
  { name: 'inspect', on: 'tab', args: ['target'], required: ['target'], description: 'Full detail on one element: selector, role, attributes, event listeners, visibility, what is covering it, and every way it can be activated. Use when a click does not have the expected effect.',
    params: { target: TARGET }, run: (t, p) => t.inspect(p.target) },
  { name: 'console', on: 'tab', description: 'DevTools console for this tab: recent log/warn/error messages and uncaught exceptions (recorded since the tab was opened or taken over).',
    params: { level: { ...S, description: 'Only this level, e.g. error, warning, log.' }, filter: S, limit: N, clear: B }, run: (t, p) => t.dev.console(p) },
  { name: 'network', on: 'tab', args: ['id'], description: 'DevTools network log for this tab. Without id: recent requests (status, method, type, size, URL). With id (e.g. r12): that request\'s headers, body sent, and response body.',
    params: { id: S, filter: { ...S, description: 'Substring of URL, type (xhr, fetch, document…), method or status.' }, failed: { ...B, description: 'Only failed requests and 4xx/5xx.' }, limit: N }, run: (t, p, cfg) => t.dev.network(p, cfg) },
  { name: 'inject', on: 'tab', pins: PINS, args: ['js'], description: 'Inject JavaScript that runs now and again before every future page load in this tab (use eval for a one-off). remove:true clears injected scripts.',
    params: { js: S, remove: B }, run: (t, p) => t.dev.inject(p) },
  { name: 'audit', on: 'tab', description: 'Structural accessibility check of the page: unnamed controls, missing alt text, heading order, duplicate ids, elements that are clickable but not keyboard reachable. Does not check colour contrast.',
    params: {}, run: (t) => t.audit() },
  { name: 'text', on: 'tab', description: 'Visible text of the page, or of one region (within).', params: { within: { ...S, description: 'A selector: only the text of that element.' }, maxChars: N }, aliases: { selector: 'within' }, run: (t, p) => t.text(p) },
  { name: 'click', on: 'tab', args: ['target'], required: ['target'], description: 'Click an element. Fails with "obscured" if something covers it. If the page does not react, retry with via "js" or "keyboard".',
    params: { target: TARGET, double: B, via: { ...S, enum: ['mouse', 'js', 'keyboard'], description: 'Default mouse.' } }, run: async (t, p, cfg, lease) => (await clickFile(t, p.target, cfg, lease)) ?? t.click(p.target, p) },
  { name: 'fill', on: 'tab', args: ['target', 'value'], required: ['target', 'value'], allowEmpty: ['value'], description: 'Replace the content of a text field (value "" clears it), or choose an option of a <select> by value or label.', params: { target: TARGET, value: S }, run: (t, p) => t.fill(p.target, String(p.value)) },
  { name: 'type', on: 'tab', args: ['text'], required: ['text'], description: 'Type text into whatever is focused, or into target after focusing it. Unlike fill, it adds to what is there.', params: { text: S, target: TARGET }, run: (t, p) => t.type(String(p.text), p.target) },
  { name: 'press', on: 'tab', args: ['key'], required: ['key'], description: 'Press a key or combo, e.g. Enter, Tab, Escape, ArrowDown, Control+A.', params: { key: S }, run: (t, p) => t.press(p.key) },
  { name: 'hover', on: 'tab', args: ['target'], required: ['target'], description: 'Move the mouse over an element.', params: { target: TARGET }, run: (t, p) => t.hover(p.target) },
  { name: 'scroll', on: 'tab', description: 'Scroll an element into view (target) or the page by pixels (dy / dx).', params: { target: TARGET, dy: N, dx: N }, aliases: { by: 'dy', y: 'dy', x: 'dx' }, run: (t, p) => t.scroll(p) },
  { name: 'wait', on: 'tab', description: 'Wait for text, a selector, or a URL to appear (or go away with gone:true), or for a fixed time.',
    params: { text: S, selector: S, url: { ...S, description: 'Part of the address the tab should reach (e.g. after a sign-in redirect), or a pattern for the whole address with * (e.g. "https://*.example.com/*/done*").' }, gone: B, ms: N, timeoutMs: N }, aliases: { timeout: 'timeoutMs', urlContains: 'url' }, run: (t, p) => t.wait(p) },
  { name: 'handoff', on: 'tab', description: 'Hand your tab to the user for a step only they can do (a captcha, a sign-in, an approval, details you must not know) and wait. The tab comes to the front with a note showing ask, and the user gets a desktop notification. Ends when the user presses Done (or declines) in the note, or when text, selector or url (as in wait) is reached. After minutes (default 4) it returns "still waiting": call it again to keep waiting. Until it ends, your actions on the tab are refused; cancel:true takes it back.',
    params: { ask: { ...S, description: 'What the user should do, in a sentence or two.' }, text: S, selector: S, url: S, gone: B, minutes: { ...N, description: 'How long this call waits before returning "still waiting" (default 4, at most 10).' }, cancel: B },
    aliases: { message: 'ask', prompt: 'ask', instructions: 'ask' }, run: (t, p, cfg, lease) => handoff(t, p, cfg, lease) },
  { name: 'overlay', on: 'tab', args: ['text'], description: 'Show the user a short note on their screen, just below the field they are in (or below target), while they work in the page themselves. With rules, the note shown is the one whose match is part of the question the user is in, so notes can be prepared for every question, or added one by one as a page reveals them: rules add to those already set. It is a separate window, not part of the page: nothing is injected, and it takes neither focus nor clicks. It follows the field and hides while the tab is not visible. clear:true removes it. Windows only.',
    params: { text: { ...S, description: 'The note: a few short lines. With rules: shown when no rule matches.' }, rules: { type: 'array', items: { type: 'object', properties: { match: S, text: S }, required: ['match', 'text'] }, description: 'Notes per question: [{ match: part of a question\'s text or /regex/, text: the note }].' }, target: { ...TARGET, description: `Element to place the note under. ${TARGET.description}` }, clear: B }, aliases: { note: 'text', message: 'text' }, run: (t, p, cfg) => overlay(t, p, cfg) },
  { name: 'watch', on: 'tab', queue: false, interruptible: true, description: 'Follow the user while they work in this tab themselves (a test, a long form), and return as soon as something happens: they move to another field (with the question it belongs to and its word count), a new question appears, the page timer passes an alertAt point, the page sends a form (method, path and status), the tab navigates, or it is closed (with the last form sent). Returns "no change" after timeoutMs (default 60000) if nothing happened; call again to keep following, nothing is missed in between. The user sees a small "following along" note, with the time left when timer is set. stop:true ends it.',
    params: { timer: { ...S, description: 'CSS selector of the page\'s countdown (text like "29:35 remaining"), read on every tick.' }, alertAt: { type: 'array', items: N, description: 'Seconds left at which to report the timer, e.g. [1200, 300, 60].' }, timeoutMs: { ...N, description: 'How long to wait for something to happen (default 60000, at most 600000).' }, stop: B },
    run: (t, p, cfg) => watch(t, p, cfg) },
  { name: 'eval', on: 'tab', args: ['js'], required: ['js'], description: 'Run JavaScript in the page and return its result. A uniform array of flat records comes back as compact rows; other values as JSON.', params: { js: S }, aliases: { expression: 'js', code: 'js', script: 'js' },
    run: async (t, p) => toText(await t.evaluate(p.js)) },
  { name: 'screenshot', on: 'tab', args: ['path'], description: 'Capture the tab as PNG. With "path" it is saved to that file; otherwise the image is returned.', params: { path: S, fullPage: B },
    run: async (t, p) => {
      const data = await t.screenshot(p);
      if (!p.path) return { text: 'screenshot', image: data };
      const out = outputPath(p.path, 'screenshot path');
      fs.writeFileSync(out, Buffer.from(data, 'base64'));
      return `saved ${out}`;
    } },
  { name: 'upload', on: 'tab', args: ['target', 'files'], required: ['target', 'files'], description: 'Attach local files to a file input, or to the button that opens a file chooser (use the button when the page ignores files set on its input).', params: { target: TARGET, files: { type: 'array', items: S, description: 'Absolute file paths.' } },
    run: (t, p) => t.upload(p.target, [].concat(p.files)) },
  { name: 'dialog', on: 'tab', args: ['action'], required: ['action'], description: 'Answer a confirm/prompt dialog that is blocking the tab.', params: { action: { ...S, enum: ['accept', 'dismiss'] }, text: { ...S, description: 'Text for a prompt dialog.' } },
    run: (t, p) => t.answerDialog(p.action === 'accept', p.text) },

  // device pack: make the page behave as another device or environment.
  { name: 'emulate', on: 'tab', pins: PINS, description: 'Emulate a device or custom viewport for this tab. Pass a device (iphone-15, pixel-8, ipad, desktop) or width+height; reset:true restores the real device.',
    params: { device: S, width: N, height: N, deviceScaleFactor: N, mobile: B, userAgent: S, reset: B }, run: (t, p) => extras.emulate(t, p) },
  { name: 'geolocation', on: 'tab', pins: PINS, description: 'Override the tab\'s geolocation, or clear it.', params: { latitude: N, longitude: N, accuracy: N, clear: B }, run: (t, p) => extras.geolocation(t, p) },
  { name: 'timezone', on: 'tab', pins: PINS, args: ['timezone'], description: 'Override the tab\'s timezone (IANA id, e.g. "Asia/Tokyo").', params: { timezone: S }, run: (t, p) => extras.timezone(t, p) },
  { name: 'offline', on: 'tab', pins: PINS, description: 'Put the tab offline (or back online with offline:false).', params: { offline: B }, run: (t, p) => extras.offline(t, p) },
  { name: 'pdf', on: 'tab', args: ['path'], description: 'Print the page to a PDF file (absolute path).', params: { path: S, landscape: B }, run: (t, p) => extras.pdf(t, p) },
  { name: 'record', on: 'tab', args: ['action', 'path'], required: ['action'], description: 'Record a video of the tab: action "start", act on the page, then "stop" with an absolute path ending .mp4, .webm or .gif ("cancel" discards). Needs ffmpeg.',
    params: { action: { ...S, enum: ['start', 'stop', 'cancel'] }, path: S, maxSeconds: { ...N, description: 'Stop capturing after this long (default 300).' } }, run: (t, p, cfg) => record(t, p, cfg) },

  // net pack: work with requests, responses and cookies directly (also the foundation for authorized testing).
  { name: 'request', on: 'tab', args: ['url'], required: ['url'], description: 'Send an HTTP request from the page, carrying its logged-in session (the standard way to call the site\'s own API). Cross-origin targets follow the browser\'s CORS rules. Returns status, headers and body.',
    params: { url: S, method: { ...S, description: 'GET (default), POST, PUT, DELETE…' }, headers: { type: 'object', description: 'Extra request headers.' }, body: { ...S, description: 'Request body.' } }, run: (t, p, cfg) => extras.request(t, p, cfg) },
  { name: 'route', on: 'lease', args: ['url'], description: 'Block or stub matching requests in every tab of your lease, including tabs opened later: set it before tab_open to cover the first page load (e.g. to keep analytics hits from being sent). remove:true clears all rules.',
    params: { url: { ...S, description: 'URL substring to match.' }, block: { ...B, description: 'Fail matching requests.' }, status: { ...N, description: 'Respond with this status instead.' }, body: { ...S, description: 'Respond with this body.' }, contentType: S, remove: B }, aliases: { pattern: 'url', tab: null }, run: (broker, lease, p) => extras.route(lease, p) },
  { name: 'cookies', on: 'tab', description: 'Read, set or delete cookies for this tab. Values are hidden unless the config allows showing them.',
    params: { action: { ...S, enum: ['get', 'set', 'delete'], description: 'Default get.' }, name: S, value: S, url: S, domain: S, path: S }, run: (t, p, cfg) => extras.cookies(t, p, cfg) },
  { name: 'download', on: 'tab', args: ['path'], required: ['path'], description: 'Save a file with the tab\'s login to path (an absolute file, or a folder to keep the server\'s file name). Give url, or a target: a link/image is fetched directly, anything else is clicked and the download it starts is caught.',
    params: { path: S, url: S, target: TARGET, timeoutMs: { ...N, description: 'How long to wait for a clicked target to start a download (default 15000).' } }, run: (t, p, cfg, lease) => download(t, p, cfg, lease) },
];

// Packs decide what an MCP client is shown up front. Tool definitions cost context in every agent session, so only
// `core` is listed by default; everything else stays reachable through the `extra` tool (see mcp.js) at no standing
// cost. The CLI and the daemon always accept every tool.
export const PACKS = {
  core: ['acquire', 'release', 'tab_open', 'tab_close', 'tab_select', 'navigate', 'snapshot', 'click', 'fill', 'press', 'wait', 'handoff', 'eval', 'screenshot', 'report_problem'],
  page: ['tab_list', 'back', 'forward', 'reload', 'text', 'type', 'hover', 'scroll', 'upload', 'dialog', 'overlay', 'watch'],
  devtools: ['console', 'network', 'inject', 'inspect', 'audit'],
  share: ['tabs_all', 'tab_take', 'tab_tag', 'activity'],
  device: ['emulate', 'geolocation', 'timezone', 'offline', 'pdf', 'record'],
  net: ['request', 'route', 'cookies', 'download'],
};

// What Tabharbor can do, by purpose: the one map the MCP instructions and the CLI help are both built from, so an
// agent learns every capability (including getting the user to act) without a schema for each. Kept terse: the MCP
// instructions are paid for in every session. Every tool is in exactly one group (checked below).
export const GUIDE = [
  ['Your own tabs', 'acquire, release (keep: leave a tab open for the user), tab_open, tab_list, tab_select, tab_close'],
  ['Read and act on a page', 'navigate, back, forward, reload, snapshot, text, screenshot, click, fill, type, press, hover, scroll, wait, upload, dialog, eval'],
  ['The user\'s tabs', 'tabs_all (the one they are in; changes), tab_take (only when asked), tab_tag (lasting name)'],
  ['Get the user to act', 'handoff (a step only they can do: captcha, sign-in, payment, secrets; you wait), overlay (a note on their screen under their field), watch (follow them as they work)'],
  ['Other agents', 'activity (check before changing shared state)'],
  ['DevTools', 'console, network, inspect, audit, inject'],
  ['Network and files', 'request, route, cookies, download, pdf'],
  ['Devices and video', 'emulate, geolocation, timezone, offline, record'],
  ['This tool misbehaved', 'report_problem'],
].map(([title, text]) => ({ title, text, tools: [...text.replace(/\([^)]*\)/g, '').matchAll(/[a-z_]+/g)].map((m) => m[0]).filter((w) => TOOLS.some((t) => t.name === w)) }));

for (const t of TOOLS) {
  if (GUIDE.filter((g) => g.tools.includes(t.name)).length !== 1) throw new Error(`Tool ${t.name} must be in exactly one GUIDE group.`);
  t.pack = Object.keys(PACKS).find((p) => PACKS[p].includes(t.name));
  if (!t.pack) throw new Error(`Tool ${t.name} is not assigned to a pack.`);
  if (t.on !== 'broker') t.params = { ...t.params, ...LEASE, ...(t.on === 'tab' ? TAB : {}) };
  t.schema = { type: 'object', properties: t.params, required: t.required || [], additionalProperties: false };
}
export const TOOL = new Map(TOOLS.map((t) => [t.name, t]));

// What goes into the shared activity log. Only actions that change something, and never what was typed:
// other agents need to know that a form was filled, not the password that went into it.
const READ_ONLY = new Set(['tab_list', 'tabs_all', 'snapshot', 'text', 'screenshot', 'inspect', 'audit', 'console', 'network', 'wait', 'hover', 'scroll', 'tab_select', 'eval', 'record', 'overlay', 'watch']);
const DATA_ONLY = new Set(['eval', 'text', 'console', 'network', 'screenshot', 'request', 'cookies']);
// Tools that reach the network under their own URL, so scope and rate limits apply to them.
const NETWORKING = new Set(['navigate', 'tab_open', 'reload', 'request', 'tab_take']);
// Tools whose whole job is to run script in the page: once sent, the script may have run even if no answer came.
const RUNS_SCRIPT = new Set(['eval', 'request', 'inject']);

/** A command Chrome did not answer in time is not a failure that "did nothing". If anything had already reached the
 *  page (input, a navigation, page script), the outcome is unknown and the agent is told to check before repeating:
 *  reporting it as a plain failure is how a chapter got published twice. Otherwise the page is busy and nothing in
 *  this call changed it. Either way, a late answer from Chrome is passed on as a note (see Tab). */
function timedOut(e, name, tab) {
  if (e.code !== 'timeout' || !e.method) return e;
  const s = Math.round(e.ms / 1000);
  if (tab.acted || RUNS_SCRIPT.has(name)) {
    tab.unsure = name;
    return new Err('outcome_unknown', `${name} reached the page, but Chrome did not confirm it within ${s}s (no answer to ${e.method}; the page is busy or hung). It may well have taken effect. Check the page (snapshot, or eval of the state you expect) before doing it again. If Chrome answers later, you get a note.`);
  }
  return new Err('page_busy', `The page did not answer within ${s}s (${e.method}): it is busy (a heavy re-render or a long-running script) or hung. This call changed nothing, but whatever ran just before it may still be in progress. Wait a few seconds and retry; snapshot with within or interactive:true asks less of the page.`);
}

/** A link to a file is fetched rather than clicked, for the same reason navigate does (see saveIfFile). */
async function clickFile(tab, target, cfg, lease) {
  const href = await tab.onElement(target, 'const a = this.closest("a[href]"); return a && !/^javascript:/i.test(a.getAttribute("href")) ? a.href : null;');
  const saved = href && await saveIfFile(tab, href, cfg, lease);
  return saved && `clicked ${target}: it links to a file. ${saved}`;
}

/** A problem report should never be lost to a wrong field name: any other text given (description, problem…) is
 *  kept as part of "what". */
function foldProblem(tool, p) {
  const extra = Object.entries(p).filter(([k, v]) => !tool.params[k] && typeof v === 'string' && v.trim());
  if (!extra.length) return p;
  const out = Object.fromEntries(Object.entries(p).filter(([k]) => tool.params[k]));
  out.what = [p.what, ...extra.map(([k, v]) => (p.what || extra.length > 1 ? `${k}: ${v}` : v))].filter(Boolean).join('\n\n');
  return out;
}
/** Parameter names agents commonly reach for (taken from the audit log) are accepted for the real ones, so a habit
 *  from another tool costs no extra round trip. A tool that takes a target also takes it as "selector". */
function unalias(tool, params) {
  const map = { ...(tool.params.target && !tool.params.selector && { selector: 'target' }), ...tool.aliases };
  let out = params;
  for (const [from, to] of Object.entries(map)) {
    if (!(from in params) || tool.params[from]) continue;
    if (out === params) out = { ...params };
    const v = out[from]; delete out[from];
    if (to && out[to] === undefined) out[to] = v;
  }
  return out;
}

function describe(name, p, tab) {
  const where = tab ? ` on ${tab.url.slice(0, 100)}` : '';
  if (name === 'navigate' || name === 'tab_open') return `${name} ${p.url || 'about:blank'}`;
  if (name === 'fill' || name === 'type') return `${name} ${p.target || 'focused element'} (${String(p.value ?? p.text ?? '').length} chars)${where}`;
  if (name === 'tab_tag') return p.remove ? `removed tag "${p.tag}"` : `tagged ${p.tab || 'its current tab'} "${p.tag}"`;
  if (name === 'tab_take') return `took over tab "${p.match}"${p.steal ? ' (steal)' : ''}`;
  return `${name} ${p.target || p.key || p.action || p.tab || ''}`.trim() + where;
}

/** Run one tool call for a client connection and write it to the audit log, whatever the outcome. Returns { text, image? }. */
export async function dispatch(broker, connId, name, params = {}) {
  const seen = {}, started = Date.now();
  let error, msg, result;
  try { return result = await execute(broker, connId, name, params, seen); }
  catch (e) { error = e.code || 'internal'; msg = Audit.message(e); throw e; }
  finally {
    // A call refused before it reached its lease (bad arguments, blocked URL, a lease that already ended) is still
    // attributed to the task that made it.
    let l = seen.lease;
    if (!l) try { l = broker.lease(params.lease, connId); } catch {}
    // Output size is recorded so efficiency can be measured over time (tabharbor stats): ~4 chars per text token,
    // and an image at what it costs a model to look at, not the length of its base64.
    const imgTokens = result?.image ? imageTokens(result.image) : undefined;
    broker.audit.write({ task: l?.task ?? broker.endedTask(params.lease), lease: (l?.id ?? params.lease)?.slice(0, 4), browser: l?.browser, tool: name,
      args: Audit.args(params, seen.tab?.inputKind ?? null), tab: seen.tabName, url: seen.url, ok: !error, error, msg, ms: Date.now() - started,
      outTokens: Math.ceil((result?.text?.length || 0) / 4) + (imgTokens || 0), img: imgTokens === undefined ? undefined : 1, imgTokens });
  }
}

async function execute(broker, connId, name, params, seen) {
  const tool = TOOL.get(name);
  if (!tool) throw new Err('unknown_tool', `No tool "${name}".`);
  if (name === 'report_problem') params = foldProblem(tool, params);
  params = unalias(tool, params);
  checkArgs(tool, params);   // first: a wrong parameter name is the likelier mistake than a missing one
  for (const k of tool.required || []) {
    if (params[k] === undefined || params[k] === null || (params[k] === '' && !tool.allowEmpty?.includes(k))) throw new Err('bad_args', `${name} needs "${k}".`);
  }
  if (params.url && (name === 'navigate' || name === 'tab_open')) checkUrl(broker.cfg, params.url);
  if (name === 'acquire') {
    const l = seen.lease = await broker.acquire(params, params.ownerPid || params.detached ? null : connId);
    const ttl = `${Math.round(l.ttlMs / 60000)} min${l.ttlCapped ? ` (the most this machine allows; you asked for ${params.ttlMinutes})` : ''}`;
    return { text: `lease ${l.id}\nbrowser: ${l.browser}\n${l.profileLabel ? `profile: ${l.profileLabel}\n` : ''}${l.proxy ? `proxy: ${l.proxy} (traffic is captured there)\n` : ''}It owns only the tabs it opens. It is reclaimed after ${ttl} idle, and ends ${broker.cfg.maxLeaseHours} h after it began in any case. Open a tab with tab_open, and call release as soon as you are finished.`, lease: l.id };
  }
  if (name === 'report_problem') {
    try { seen.lease = broker.lease(params.lease, connId); } catch {}
    Audit.reportProblem(PROBLEMS_FILE, AUDIT_FILE, { task: seen.lease?.task, what: params.what, expected: params.expected });
    return { text: `recorded in ${PROBLEMS_FILE}` };
  }
  if (name === 'activity') {
    let viewer = null; try { viewer = broker.lease(params.lease, connId); } catch {}
    return { text: broker.activity(viewer, params.limit) };
  }
  const lease = seen.lease = broker.lease(params.lease, connId);
  broker.touch(lease);
  // A task given an allowlist stays on it; a task given a rate limit is smoothed to it. Applies to anything that
  // reaches the network with a URL of its own (navigate, open a tab, send a request, take over a tab).
  if (NETWORKING.has(name)) { if (params.url) checkScope(lease, params.url, name === 'request' ? 'request' : 'open'); await rateWait(lease); }
  lease.busy++;
  try {
    let out, tab;
    if (tool.on === 'lease') out = await tool.run(broker, lease, params);
    else {
      tab = seen.tab = broker.tab(lease, params.tab);
      seen.tabName = params.tab || lease.current; seen.url = tab.url; tab.inputKind = null; tab.acted = false;
      // A tab handed to the user is theirs until the handoff ends: the task may look, not act.
      if (tab.handoff && name !== 'handoff' && !READ_ONLY.has(name)) throw new Err('with_user', `${seen.tabName} is with the user (handoff: "${tab.handoff.ask}"), so ${name} is refused until they finish. Call handoff to wait for them, or handoff with cancel:true to take the tab back.`);
      // A tab that has ended up on a blocked or out-of-scope site can only be navigated away from.
      if (name !== 'navigate' && name !== 'back') { checkUrl(broker.cfg, tab.url, 'act on'); checkScope(lease, tab.url, 'act on'); }
      const go = () => tool.run(tab, params, broker.cfg, lease);
      out = await (tool.queue === false ? go() : tab.run(go)).catch((e) => { throw explainWrite(timedOut(e, name, tab)); });
      if (tool.pins) tool.pins(params) ? tab.pinned.add(name) : tab.pinned.delete(name);
    }
    const res = typeof out === 'string' ? { text: out } : out;
    if (!READ_ONLY.has(name)) broker.record(lease, describe(name, params, tab));
    tab ||= lease.tabs.get(lease.current);
    const clash = tab && !tab.gone && broker.sameSite(lease, tab);
    if (clash) lease.notes.push(clash);
    // Tools that return page data keep their output exact; notes wait for the next ordinary call.
    const notes = DATA_ONLY.has(name) ? [] : broker.takeNotes(lease);
    if (notes.length) res.text += '\n' + notes.map((n) => `Note: ${n}`).join('\n');
    return res;
  } finally { lease.busy--; broker.touch(lease); }
}
