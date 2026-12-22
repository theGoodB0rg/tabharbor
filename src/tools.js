// The single definition of what an agent can do. The MCP server and the CLI are both generated from this table,
// so the two interfaces cannot drift apart.
import fs from 'node:fs';
import { outputPath } from './policy.js';
import { toText } from './format.js';
import * as extras from './extras.js';
import * as act from './act.js';
import * as read from './read.js';
import { clickFile, goTo, history, reload } from './navigate.js';
import { download } from './download.js';
import { handoff } from './handoff.js';
import { record } from './record.js';
import { overlay } from './overlay.js';
import { wait } from './wait.js';
import { watch } from './watch.js';

const S = { type: 'string' }, N = { type: 'number' }, B = { type: 'boolean' };
const LEASE = { lease: { ...S, description: 'Lease id. Optional if you hold exactly one.' } };
const TAB = { tab: { ...S, description: 'Your tab (t1, t2…). Default: current.' } };
const TARGET = { ...S, description: 'Snapshot ref (e12) or selector: CSS, text=Save, button:has-text("Save"), "form >> nth=1"; into a frame: "iframe[title=Pay] >> #card".' };

// One row per tool; everything the rest of the program needs to know about a tool is in its row.
//   on         'tab': run(tab, params, cfg, lease). 'lease': run(broker, lease, params). 'broker': handled in dispatch.js
//   pack       listed up front for an MCP client that asks for this pack (PACKS below)
//   group      where the guide names it, with `hint` after it (GUIDE below)
//   args       positional order for the CLI
// What it does decides how it is treated:
//   reads      only looks: allowed while the tab is with the user, and not news for other tasks
//   data       its output is page data and stays exact: notes wait for the next call
//   net        reaches the network under its own URL: scope and rate limits apply
//   script     runs script in the page: once sent it may have run, even if no answer came
//   repeat     doing it twice is the same as doing it once, so a client may repeat it after a lost connection
//   pins(p)    leaves state on the tab's session that a restart would drop, so restarts wait for that tab to close
//   queue      false: runs beside the tab's other calls instead of after them (a long wait that only reads)
//   limit      ms its work may take in all; false: it has a time limit of its own. Default: see dispatch.js
//   interruptible   a restart may answer it with "retry"; the client repeats it on the new daemon
const PINS = (p) => !(p.reset || p.clear || p.remove || p.offline === false);
export const TOOLS = [
  { name: 'acquire', pack: 'core', group: 'tabs', on: 'broker', args: ['task'], required: ['task'],
    description: 'Start a browser task. Returns a lease that owns its own tabs. Default is the user\'s logged-in Chrome; browser "isolated" gives a clean one. Always release when done.',
    params: { task: { ...S, description: 'Short name of what you are doing, e.g. "check-gmail".' }, browser: { ...S, description: 'Browser name or "isolated".' }, profile: { ...S, description: 'Chrome profile by name (e.g. "Vera"). Default: the main one.' }, ttlMinutes: { ...N, description: 'Idle minutes before reclaim (default 15, capped by the machine\'s config).' }, ownerPid: { ...N, description: 'CLI use: reclaim the lease when this process exits.' }, allowedSites: { type: 'array', items: S, description: 'Confine this task to these hosts (and subdomains), e.g. a bounty scope. Anything else is refused.' }, rateLimitPerMin: { ...N, description: 'Cap this task\'s navigations and requests to N per minute.' }, header: { ...S, description: 'Add this header to the task\'s requests, as "Name: value" (e.g. a program-required identifier); only to allowedSites hosts when those are given.' }, proxy: { ...S, description: 'Isolated browser only: route this task\'s traffic through a capture proxy as "host:port" (e.g. Caido "127.0.0.1:8080"), so every request is recorded and replayable. "none" disables the configured default. Never allowed on the user\'s real Chrome.' } } },
  { name: 'release', pack: 'core', group: 'tabs', hint: 'keep: leave a tab open for the user', on: 'lease', description: 'Finish the task: closes every tab this lease opened and frees it. When the result is a tab for the user, pass keep to leave it open for them instead of holding the lease. A tab still handed to the user (handoff) is always left open.',
    params: { keep: { type: 'array', items: S, description: 'Your tabs (t1, t2…) to hand to the user: left open, owned by no task.' } },
    run: async (broker, lease, p) => {
      const { kept, moved, left, closed } = await broker.release(lease.id, 'released', [...new Set([].concat(p.keep || []))]);
      // Taken-over tabs are not closed, and saying "all closed" of them sent an agent back to check.
      const took = left.length ? `; taken-over tabs left open as they were: ${left.join(', ')}` : '';
      return (kept.length ? `released; left open for the user: ${kept.join(', ')}${took}; every other tab of this lease is closed`
        : left.length ? `released${took}; ${closed ? `the ${closed} tab(s) this lease opened are closed` : 'this lease had opened no tabs of its own'}` : 'released; all tabs of this lease are closed')
        + (moved.length ? `\nTaken-over tabs left on a different page than the user had: ${moved.join('; ')}.` : '');
    } },

  { name: 'tab_open', pack: 'core', group: 'tabs', net: true, on: 'lease', args: ['url'], description: 'Open a new tab owned by your lease (in the background, without taking window focus) and make it current.', params: { url: S },
    run: async (broker, lease, p) => { const r = await broker.openTab(lease, p.url); return `opened ${r.name}\n${r.text}`; } },
  { name: 'tab_list', pack: 'page', group: 'tabs', reads: true, repeat: true, on: 'lease', description: 'List the tabs of your lease. Other tasks\' tabs and the user\'s own tabs are never visible.', params: {},
    run: async (broker, lease) => [...lease.tabs].map(([n, t]) => `${n === lease.current ? '→' : ' '} ${n}  ${t.title || ''}  ${t.url}`).join('\n') || 'no open tabs' },
  { name: 'tab_select', pack: 'core', group: 'tabs', reads: true, repeat: true, on: 'lease', args: ['tab'], required: ['tab'], description: 'Make another tab of your lease the current one.', params: { tab: S },
    run: async (broker, lease, p) => { const t = broker.tab(lease, p.tab); lease.current = [...lease.tabs].find(([, x]) => x === t)[0]; return `current tab is ${lease.current}`; } },
  { name: 'tab_close', pack: 'core', group: 'tabs', on: 'lease', args: ['tab'], description: 'Close one tab of your lease (default: the current one).', params: { tab: S },
    run: (broker, lease, p) => broker.closeTab(lease, p.tab) },
  { name: 'tabs_all', pack: 'share', group: 'user_tabs', hint: 'the one they are in; changes', reads: true, repeat: true, on: 'lease', description: 'List every tab open in the browser by window, with who holds each, its tags, which tab each window shows and which one the user is in now, and when each was opened or navigated. Read-only. Use it for "the tab I am on", "the tab I just opened", or a tab to take over.',
    params: { changes: { ...B, description: 'Also list tabs opened, closed and navigated since your previous tabs_all.' } }, run: (broker, lease, p) => broker.tabsAll(lease, p) },
  { name: 'tab_tag', pack: 'share', group: 'user_tabs', hint: 'lasting name', on: 'lease', args: ['tag', 'tab'], required: ['tag'],
    description: 'Put a lasting name on a tab, e.g. "goodnovel-contract", so you or a later task can find that exact tab again after it navigates, moves window, or changes lease. A closed tagged tab is reported as closed, with its last URL; the tag never moves to another tab by itself.',
    params: { tag: S, tab: { ...S, description: 'Your tab (t1…), or any open tab by tabs_all id, tag, or a unique part of its URL or title. Default: your current tab.' }, remove: { ...B, description: 'Take the tag off.' } },
    run: (broker, lease, p) => broker.tagTab(lease, p.tag, p.tab, p.remove) },
  { name: 'tab_take', pack: 'share', group: 'user_tabs', hint: 'only when asked', net: true, on: 'lease', args: ['match'], required: ['match'],
    description: 'Take over a tab that is already open (for example one the user has open) instead of opening a new one. Only do this when the user asked for it or it clearly serves the task. A tab another task is using is refused unless steal is true. Taken-over tabs are left open when you release.',
    params: { match: { ...S, description: 'Tab id or tag from tabs_all, or a unique part of its URL or title.' }, steal: { ...B, description: 'Also take a tab another task is currently using (interrupts that task).' } }, aliases: { id: 'match', tab: 'match' },
    run: (broker, lease, p) => broker.adoptTab(lease, p.match, p.steal) },
  { name: 'report_problem', pack: 'core', group: 'report', on: 'broker', args: ['what'], required: ['what'],
    description: 'Record that this browser tool itself misbehaved (hang, wrong tab, wrong result, confusing error, missing capability). Not for website errors.',
    params: { what: { ...S, description: 'What you did and what went wrong, with the exact error text if any.' }, expected: { ...S, description: 'What you expected instead.' }, ...LEASE } },
  { name: 'activity', pack: 'share', group: 'others', hint: 'check before changing shared state', repeat: true, on: 'broker', description: 'See which other tasks are using the browser right now, what tabs they have, and what they recently did. Check this before changing shared state on a site (settings, drafts, carts) that another task may also be using.',
    params: { limit: { ...N, description: 'How many recent actions to show (default 25).' }, ...LEASE } },

  { name: 'navigate', pack: 'core', group: 'page', net: true, on: 'tab', args: ['url'], required: ['url'], description: 'Load a URL in your tab. A file is saved, and the result says where; a PDF, audio or video file is then also shown in the tab from that copy.', params: { url: S }, run: (t, p, cfg, lease) => goTo(t, p.url, cfg, lease) },
  { name: 'back', pack: 'page', group: 'page', on: 'tab', description: 'Go back in history.', params: {}, run: (t) => history(t, -1) },
  { name: 'forward', pack: 'page', group: 'page', on: 'tab', description: 'Go forward in history.', params: {}, run: (t) => history(t, 1) },
  { name: 'reload', pack: 'page', group: 'page', net: true, on: 'tab', description: 'Reload the page.', params: {}, run: (t) => reload(t) },
  { name: 'snapshot', pack: 'core', group: 'page', reads: true, repeat: true, on: 'tab', description: 'Read the page as an accessibility tree; interactive elements carry refs like [ref=e12] for click/fill. Prefer over screenshots.',
    params: { interactive: { ...B, description: 'Only interactive elements (much shorter).' }, selectors: { ...B, description: 'Verbose: also give a CSS selector for every interactive element.' }, within: { ...S, description: 'A CSS selector: read only that region of the page (far fewer tokens).' }, changes: { ...B, description: 'Only lines new since this tab\'s previous snapshot, e.g. to see what an action did.' }, maxChars: N }, run: read.snapshot },
  { name: 'inspect', pack: 'devtools', group: 'devtools', reads: true, repeat: true, on: 'tab', args: ['target'], required: ['target'], description: 'Full detail on one element: selector, role, attributes, event listeners, visibility, what is covering it, and every way it can be activated. Use when a click does not have the expected effect.',
    params: { target: TARGET }, run: (t, p) => read.inspect(t, p.target) },
  { name: 'console', pack: 'devtools', group: 'devtools', reads: true, data: true, on: 'tab', description: 'DevTools console for this tab: recent log/warn/error messages and uncaught exceptions (recorded since the tab was opened or taken over).',
    params: { level: { ...S, description: 'Only this level, e.g. error, warning, log.' }, filter: S, limit: N, clear: B }, run: (t, p) => t.dev.console(p) },
  { name: 'network', pack: 'devtools', group: 'devtools', reads: true, data: true, repeat: true, on: 'tab', args: ['id'], description: 'DevTools network log for this tab. Without id: recent requests (status, method, type, size, URL). With id (e.g. r12): that request\'s headers, body sent, and response body.',
    params: { id: S, filter: { ...S, description: 'Substring of URL, type (xhr, fetch, document…), method or status.' }, failed: { ...B, description: 'Only failed requests and 4xx/5xx.' }, limit: N }, run: (t, p, cfg) => t.dev.network(p, cfg) },
  { name: 'inject', pack: 'devtools', group: 'devtools', script: true, on: 'tab', pins: PINS, args: ['js'], description: 'Inject JavaScript that runs now and again before every future page load in this tab (use eval for a one-off). remove:true clears injected scripts.',
    params: { js: S, remove: B }, run: (t, p) => t.dev.inject(p) },
  { name: 'audit', pack: 'devtools', group: 'devtools', reads: true, repeat: true, on: 'tab', description: 'Structural accessibility check of the page: unnamed controls, missing alt text, heading order, duplicate ids, elements that are clickable but not keyboard reachable. Does not check colour contrast.',
    params: {}, run: (t) => read.audit(t) },
  { name: 'text', pack: 'page', group: 'page', reads: true, data: true, repeat: true, on: 'tab', description: 'Visible text of the page, or of one region (within).', params: { within: { ...S, description: 'A selector: only the text of that element.' }, maxChars: N }, aliases: { selector: 'within' }, run: read.text },
  { name: 'click', pack: 'core', group: 'page', on: 'tab', args: ['target'], required: ['target'], description: 'Click an element. Says what the page did: what appeared, was sent or was ticked, or that nothing happened (then retry with via "js" or "keyboard").',
    params: { target: TARGET, double: B, via: { ...S, enum: ['mouse', 'js', 'keyboard'], description: 'Default mouse.' } }, run: async (t, p, cfg, lease) => (await clickFile(t, p.target, cfg, lease)) ?? act.click(t, p.target, p) },
  { name: 'fill', pack: 'core', group: 'page', on: 'tab', args: ['target', 'value'], required: ['target', 'value'], allowEmpty: ['value'], description: 'Replace the content of a text field (value "" clears it), or choose an option of a <select> by value or label.', params: { target: TARGET, value: S }, run: (t, p) => act.fill(t, p.target, String(p.value)) },
  { name: 'type', pack: 'page', group: 'page', on: 'tab', args: ['text'], required: ['text'], description: 'Type text into whatever is focused, or into target after focusing it. Unlike fill, it adds to what is there.', params: { text: S, target: TARGET }, run: (t, p) => act.type(t, String(p.text), p.target) },
  { name: 'press', pack: 'core', group: 'page', on: 'tab', args: ['key'], required: ['key'], description: 'Press a key or combo, e.g. Enter, Tab, Escape, ArrowDown, Control+A.', params: { key: S }, run: (t, p) => act.press(t, p.key) },
  { name: 'hover', pack: 'page', group: 'page', reads: true, repeat: true, on: 'tab', args: ['target'], required: ['target'], description: 'Move the mouse over an element.', params: { target: TARGET }, run: (t, p) => act.hover(t, p.target) },
  { name: 'scroll', pack: 'page', group: 'page', reads: true, on: 'tab', description: 'Scroll an element into view (target) or the page by pixels (dy / dx).', params: { target: TARGET, dy: N, dx: N }, aliases: { by: 'dy', y: 'dy', x: 'dx' }, run: act.scroll },
  { name: 'wait', limit: false, pack: 'core', group: 'page', reads: true, repeat: true, on: 'tab', description: 'Wait for text, a selector, or a URL to appear (or go away with gone:true), or for a fixed time.',
    params: { text: S, selector: S, url: { ...S, description: 'Part of the address the tab should reach (e.g. after a sign-in redirect), or a pattern for the whole address with * (e.g. "https://*.example.com/*/done*").' }, gone: B, ms: { ...N, description: 'A fixed time; rarely needed: click, press and upload already wait for what they set off.' }, timeoutMs: N }, aliases: { timeout: 'timeoutMs', urlContains: 'url' }, run: wait },
  { name: 'handoff', limit: false, queue: false, pack: 'core', group: 'ask', hint: 'a step only they can do: captcha, sign-in, payment, secrets; you wait', repeat: true, on: 'tab', description: 'Hand your tab to the user for a step only they can do (a captcha, a sign-in, an approval, details you must not know) and wait. The tab comes to the front with a note showing ask, and the user gets a desktop notification. Ends when the user presses Done (or declines) in the note, or when text, selector or url (as in wait) is reached. After minutes (default 4) it returns "still waiting": call it again to keep waiting. Until it ends, your actions on the tab are refused; cancel:true takes it back.',
    params: { ask: { ...S, description: 'What the user should do, in a sentence or two.' }, text: S, selector: S, url: S, gone: B, minutes: { ...N, description: 'How long this call waits before returning "still waiting" (default 4, at most 10).' }, cancel: B },
    aliases: { message: 'ask', prompt: 'ask', instructions: 'ask' }, run: handoff },
  { name: 'overlay', pack: 'page', group: 'ask', hint: 'a note on their screen under their field', reads: true, on: 'tab', args: ['text'], description: 'Show the user a short note on their screen, just below the field they are in (or below target), while they work in the page themselves. With rules, the note shown is the one whose match is part of the question the user is in, so notes can be prepared for every question, or added one by one as a page reveals them: rules add to those already set. It is a separate window, not part of the page: nothing is injected, and it takes neither focus nor clicks. It follows the field and hides while the tab is not visible. clear:true removes it. Windows only.',
    params: { text: { ...S, description: 'The note: a few short lines. With rules: shown when no rule matches.' }, rules: { type: 'array', items: { type: 'object', properties: { match: S, text: S }, required: ['match', 'text'] }, description: 'Notes per question: [{ match: part of a question\'s text or /regex/, text: the note }].' }, target: { ...TARGET, description: `Element to place the note under. ${TARGET.description}` }, clear: B }, aliases: { note: 'text', message: 'text' }, run: overlay },
  { name: 'watch', limit: false, pack: 'page', group: 'ask', hint: 'follow them as they work', reads: true, repeat: true, on: 'tab', queue: false, interruptible: true, description: 'Follow the user while they work in this tab themselves (a test, a long form), and return as soon as something happens: they move to another field (with the question it belongs to and its word count), a new question appears, the page timer passes an alertAt point, the page sends a form (method, path and status), the tab navigates, or it is closed (with the last form sent). Returns "no change" after timeoutMs (default 60000) if nothing happened; call again to keep following, nothing is missed in between. The user sees a small "following along" note, with the time left when timer is set. stop:true ends it.',
    params: { timer: { ...S, description: 'CSS selector of the page\'s countdown (text like "29:35 remaining"), read on every tick.' }, alertAt: { type: 'array', items: N, description: 'Seconds left at which to report the timer, e.g. [1200, 300, 60].' }, timeoutMs: { ...N, description: 'How long to wait for something to happen (default 60000, at most 600000).' }, stop: B },
    run: watch },
  { name: 'eval', limit: false, pack: 'core', group: 'page', reads: true, data: true, script: true, on: 'tab', args: ['js'], required: ['js'], description: 'Run JavaScript in the page and return its result. A uniform array of flat records comes back as compact rows; other values as JSON.', params: { js: S, timeoutMs: { ...N, description: 'For a script that awaits something long (default 30000, at most 600000).' } }, aliases: { expression: 'js', code: 'js', script: 'js', timeout: 'timeoutMs' },
    run: async (t, p) => toText(await t.evaluate(p.js, p.timeoutMs === undefined ? undefined : Math.min(Math.max(Number(p.timeoutMs) || 0, 1000), 600000))) },
  { name: 'screenshot', pack: 'core', group: 'page', reads: true, data: true, repeat: true, on: 'tab', args: ['path'], description: 'Capture the tab as PNG. With "path" it is saved to that file; otherwise the image is returned.', params: { path: S, fullPage: B },
    run: async (t, p) => {
      const data = await read.screenshot(t, p);
      if (!p.path) return { text: 'screenshot', image: data };
      const out = outputPath(p.path, 'screenshot path');
      fs.writeFileSync(out, Buffer.from(data, 'base64'));
      return `saved ${out}`;
    } },
  { name: 'upload', pack: 'page', group: 'page', on: 'tab', args: ['target', 'files'], required: ['target', 'files'], description: 'Attach local files to a file input, or to the button that opens a file chooser (use the button when the page ignores files set on its input).', params: { target: TARGET, files: { type: 'array', items: S, description: 'Absolute file paths.' } },
    run: (t, p) => act.upload(t, p.target, [].concat(p.files)) },
  { name: 'dialog', pack: 'page', group: 'page', on: 'tab', args: ['action'], required: ['action'], description: 'Answer a confirm/prompt dialog that is blocking the tab.', params: { action: { ...S, enum: ['accept', 'dismiss'] }, text: { ...S, description: 'Text for a prompt dialog.' } },
    run: (t, p) => t.answerDialog(p.action === 'accept', p.text) },

  // device pack: make the page behave as another device or environment.
  { name: 'emulate', pack: 'device', group: 'device', on: 'tab', pins: PINS, description: 'Emulate a device or custom viewport for this tab. Pass a device (iphone-15, pixel-8, ipad, desktop) or width+height; reset:true restores the real device.',
    params: { device: S, width: N, height: N, deviceScaleFactor: N, mobile: B, userAgent: S, reset: B }, run: extras.emulate },
  { name: 'geolocation', pack: 'device', group: 'device', on: 'tab', pins: PINS, description: 'Override the tab\'s geolocation, or clear it.', params: { latitude: N, longitude: N, accuracy: N, clear: B }, run: extras.geolocation },
  { name: 'timezone', pack: 'device', group: 'device', on: 'tab', pins: PINS, args: ['timezone'], description: 'Override the tab\'s timezone (IANA id, e.g. "Asia/Tokyo").', params: { timezone: S }, run: extras.timezone },
  { name: 'offline', pack: 'device', group: 'device', on: 'tab', pins: PINS, description: 'Put the tab offline (or back online with offline:false).', params: { offline: B }, run: extras.offline },
  { name: 'pdf', pack: 'device', group: 'net', on: 'tab', args: ['path'], description: 'Print the page to a PDF file (absolute path).', params: { path: S, landscape: B }, run: extras.pdf },
  { name: 'record', limit: false, pack: 'device', group: 'device', reads: true, on: 'tab', args: ['action', 'path'], required: ['action'], description: 'Record a video of the tab: action "start", act on the page, then "stop" with an absolute path ending .mp4, .webm or .gif ("cancel" discards). Needs ffmpeg.',
    params: { action: { ...S, enum: ['start', 'stop', 'cancel'] }, path: S, maxSeconds: { ...N, description: 'Stop capturing after this long (default 300).' } }, run: record },

  // net pack: work with requests, responses and cookies directly (also the foundation for authorized testing).
  { name: 'request', pack: 'net', group: 'net', data: true, net: true, script: true, on: 'tab', args: ['url'], required: ['url'], description: 'Send an HTTP request from the page, carrying its logged-in session (the standard way to call the site\'s own API). Cross-origin targets follow the browser\'s CORS rules. Returns status, headers and body.',
    params: { url: S, method: { ...S, description: 'GET (default), POST, PUT, DELETE…' }, headers: { type: 'object', description: 'Extra request headers.' }, body: { ...S, description: 'Request body.' } }, run: extras.request },
  { name: 'route', pack: 'net', group: 'net', on: 'lease', args: ['url'], description: 'Block or stub matching requests in every tab of your lease, including tabs opened later: set it before tab_open to cover the first page load (e.g. to keep analytics hits from being sent). remove:true clears all rules.',
    params: { url: { ...S, description: 'URL substring to match.' }, block: { ...B, description: 'Fail matching requests.' }, status: { ...N, description: 'Respond with this status instead.' }, body: { ...S, description: 'Respond with this body.' }, contentType: S, remove: B }, aliases: { pattern: 'url', tab: null }, run: (broker, lease, p) => extras.route(lease, p) },
  { name: 'cookies', pack: 'net', group: 'net', data: true, on: 'tab', description: 'Read, set or delete cookies for this tab. Values are hidden unless the config allows showing them.',
    params: { action: { ...S, enum: ['get', 'set', 'delete'], description: 'Default get.' }, name: S, value: S, url: S, domain: S, path: S }, run: extras.cookies },
  { name: 'download', limit: false, pack: 'net', group: 'net', on: 'tab', args: ['path'], required: ['path'], description: 'Save a file with the tab\'s login to path (an absolute file, or a folder to keep the server\'s file name). Give url, or a target: a link/image is fetched directly, anything else is clicked and the download it starts is caught.',
    params: { path: S, url: S, target: TARGET, timeoutMs: { ...N, description: 'How long to wait for a clicked target to start a download (default 15000).' } }, run: download },
];

// Packs decide what an MCP client is shown up front. Tool definitions cost context in every agent session, so only
// `core` is listed by default; everything else stays reachable through the `extra` tool (see mcp.js) at no standing
// cost. The CLI and the daemon always accept every tool.
const by = (key, value) => TOOLS.filter((t) => t[key] === value);
export const PACKS = Object.fromEntries(['core', 'page', 'devtools', 'share', 'device', 'net'].map((p) => [p, by('pack', p).map((t) => t.name)]));

// What Tabharbor can do, by purpose: the one map the MCP instructions and the CLI help are both built from, so an
// agent learns every capability (including getting the user to act) without a schema for each. Kept terse: the MCP
// instructions are paid for in every session.
export const GUIDE = Object.entries({
  tabs: 'Your own tabs', page: 'Read and act on a page', user_tabs: 'The user\'s tabs', ask: 'Get the user to act', others: 'Other agents',
  devtools: 'DevTools', net: 'Network and files', device: 'Devices and video', report: 'This tool misbehaved',
}).map(([group, title]) => ({ title, tools: by('group', group).map((t) => t.name), text: by('group', group).map((t) => t.name + (t.hint ? ` (${t.hint})` : '')).join(', ') }));

for (const t of TOOLS) {
  if (!PACKS[t.pack] || GUIDE.filter((g) => g.tools.includes(t.name)).length !== 1) throw new Error(`Tool ${t.name} needs a known pack and group.`);
  if (t.on !== 'broker') t.params = { ...t.params, ...LEASE, ...(t.on === 'tab' ? TAB : {}) };
  t.schema = { type: 'object', properties: t.params, required: t.required || [], additionalProperties: false };
}
export const TOOL = new Map(TOOLS.map((t) => [t.name, t]));
