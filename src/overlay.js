// A note for the user on their own screen, placed just below an element of the tab (default: the field that has
// focus), for work the user does themselves while an agent reads along: hints, a checklist, the next step.
//
// The note is a separate window (overlay.py), not part of the page: nothing is injected, the page cannot see or
// change it, and it neither takes focus nor catches clicks. It follows its element as the page scrolls and hides
// while the tab is not the visible one. One note exists at a time; it goes when the tab is closed or released.
// Only the user sees it: screen recordings, screenshots and screen sharing leave it out (config: overlayInRecordings).
// Windows only; needs Python with tkinter (config: pythonPath).
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Err } from './errors.js';

const SCRIPT = fileURLToPath(new URL('./overlay.py', import.meta.url));
const FOLLOW_MS = 400, MAX_CHARS = 1500;
// Runs in the page with `this` as the anchor element, or as the window when the focused field is the anchor.
const MEASURE = `const el = this instanceof Element ? this : document.activeElement;
  const r = el && el !== document.body && el !== document.documentElement ? el.getBoundingClientRect() : null;
  return { shown: document.visibilityState === 'visible', sx: screenX, sy: screenY, ow: outerWidth, oh: outerHeight, iw: innerWidth, ih: innerHeight,
    dpr: devicePixelRatio, left: r && r.left, bottom: r && r.bottom, width: r && r.width };`;

let win = null;       // the window process, started on first use and kept for the daemon's lifetime
let current = null;   // the note being shown: { tab, timer, last }

/** The overlay tool: show text below target (or the focused field), replace it, or clear it. */
export async function overlay(tab, { text, target, clear } = {}, cfg = {}) {
  if (clear) { const had = current?.tab === tab; if (had) end(); return had ? 'overlay removed' : 'This tab has no overlay; nothing to remove.'; }
  text = String(text ?? '').trim().slice(0, MAX_CHARS);
  if (!text) throw new Err('bad_args', 'overlay needs "text" to show, or clear:true.');
  if (tab.isolated && cfg.isolated?.headless !== false) throw new Err('bad_args', 'The isolated browser is headless, so the user cannot see this tab. Use a tab of the user\'s Chrome instead (acquire without browser "isolated").');
  const measure = () => (target ? tab.onElement(target, MEASURE) : tab.evaluate(`(function () { ${MEASURE} }).call(window)`));
  const first = await measure();   // a bad target fails here, before anything is shown
  await start(cfg);
  end();
  const note = current = { tab, last: null, timer: null };
  const place = (geo) => { if (current === note) send(note, geo?.shown ? { text, geo } : { text: '' }); };
  tab.overlay = { end };
  place(first);
  note.timer = setInterval(() => { if (tab.gone) end(); else measure().then(place, () => {}); }, FOLLOW_MS);
  return `showing the note below ${target || 'the focused field'}${first.shown ? '' : ' (hidden until the tab is the visible one)'}. It follows that element, and is outside the page. Call overlay again to change it, or with clear:true to remove it.`;
}

/** Remove the note, if any. The window stays for the next one. */
function end() {
  if (!current) return;
  clearInterval(current.timer);
  send(current, { text: '' });
  current.tab.overlay = null;
  current = null;
}

function send(note, message) {
  const line = JSON.stringify(message);
  if (line === note.last || !win) return;
  note.last = line;
  win.stdin.write(line + '\n');
}

/** Start the window process if it is not running. Rejects with the reason when it cannot show anything. */
function start(cfg) {
  if (win) return Promise.resolve();
  if (process.platform !== 'win32') return Promise.reject(new Err('overlay_unavailable', 'The overlay is only implemented on Windows.'));
  return new Promise((resolve, reject) => {
    const cmd = cfg.pythonPath || 'python';
    const p = spawn(cmd, cfg.overlayInRecordings ? [SCRIPT, '--in-recordings'] : [SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });   // hides python's console, not the note
    let err = '';
    const fail = (why) => { clearTimeout(timer); p.kill(); reject(new Err('overlay_unavailable', `The overlay window could not be started: ${why}. It needs Python with tkinter; set "pythonPath" in the config if python is not on PATH.`)); };
    const timer = setTimeout(() => fail('no answer within 10 s'), 10000);
    p.stderr.on('data', (d) => { err += d; });
    p.stdin.on('error', () => {});
    p.on('error', (e) => fail(`${cmd}: ${e.code || e.message}`));
    p.on('exit', (code) => { if (win === p) { win = null; end(); } else fail(err.trim().split('\n').pop() || `exit code ${code}`); });
    p.stdout.once('data', () => { clearTimeout(timer); win = p; resolve(); });
  });
}
