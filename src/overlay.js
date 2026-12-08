// A note for the user on their own screen, for work the user does themselves while an agent reads along: hints, a
// checklist, the next step. Placed just below the field the user is in (or below a given element), it follows that
// field as the page scrolls and hides while the tab is not the visible one.
//
// Notes can be matched to questions: each rule pairs a piece of a question's text with a note, and the note shown is
// the one whose question the user is in. That works for pages that show one question at a time as well as for pages
// that show all of them: what counts is the question the field belongs to, not its position. While a task follows
// the tab (watch), a small "following along" note shows when there is nothing else to say, and every note carries a
// footer with the page's time left and the words in the field, when known.
//
// The note is a separate window (overlay.py), not part of the page: nothing is injected, the page cannot see or
// change it, and it neither takes focus nor catches clicks. One note exists at a time; it goes when the tab is closed
// or released. Only the user sees it: screen recordings, screenshots and screen sharing leave it out (config:
// overlayInRecordings). Windows only; needs Python with tkinter (config: pythonPath).
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Err } from './errors.js';
import { FOLLOW_MS, GEO, Watcher, clock } from './watch.js';

const SCRIPT = fileURLToPath(new URL('./overlay.py', import.meta.url));
const MAX_CHARS = 1500, MAX_RULES = 60, FOLLOWING = '● following along';
const MEASURE = `${GEO} return __geo(this);`;

let win = null;       // the window process, started on first use and kept for the daemon's lifetime
let current = null;   // the note being shown: { tab, text, rules, target, stop, last, shownFor }

/** The overlay tool: show a note (text, rules matched to questions, or both), add to it, or clear it. */
export async function overlay(tab, { text, target, rules, clear } = {}, cfg = {}) {
  if (clear) {
    const had = current?.tab === tab && !!(current.text || current.rules.length);
    if (current?.tab === tab) end();
    if (tab.watcher?.armed) await follow(tab, cfg).catch(() => {});
    return had ? 'overlay removed' : 'This tab has no overlay; nothing to remove.';
  }
  text = String(text ?? '').trim().slice(0, MAX_CHARS);
  const add = [].concat(rules || []).map((r) => ({ match: String(r?.match ?? '').trim(), text: String(r?.text ?? '').trim().slice(0, MAX_CHARS) }));
  if (add.some((r) => !r.match || !r.text)) throw new Err('bad_args', 'Each rule needs "match" (part of a question\'s text, or /a regex/) and "text" (the note for it).');
  if (!text && !add.length) throw new Err('bad_args', 'overlay needs "text" to show, "rules" for notes matched to questions, or clear:true.');
  if (tab.isolated && cfg.isolated?.headless !== false) throw new Err('bad_args', 'The isolated browser is headless, so the user cannot see this tab. Use a tab of the user\'s Chrome instead (acquire without browser "isolated").');
  const first = target ? await tab.onElement(target, MEASURE) : null;   // a bad target fails here, before anything is shown
  await start(cfg);
  // Rules and text add to the note this tab already shows (unless it is anchored to an element): a page that reveals
  // its questions one by one gets one rule per question as they appear, without resending the others.
  let note = current?.tab === tab && !current.target && !target ? current : null;
  if (!note) { end(); note = current = { tab, text: '', rules: [], target: target || null, last: null }; tab.overlay = { end }; }
  if (text) note.text = text;
  for (const r of add) { const i = note.rules.findIndex((x) => x.match === r.match); if (i >= 0) note.rules[i] = r; else note.rules.push(r); }
  note.rules.splice(0, note.rules.length - MAX_RULES);
  note.stop ||= target ? anchored(note, target, first) : Watcher.of(tab).subscribe((s) => render(note, s));
  const what = note.rules.length ? `${note.rules.length} note(s) matched to questions${note.text ? ' plus a default note' : ''}` : 'the note';
  return `showing ${what} below ${target || 'the field the user is in'}${first && !first.shown ? ' (hidden until the tab is the visible one)' : ''}. It follows that element, and is outside the page. Call overlay again to add rules or change the text, or with clear:true to remove it.`;
}

/** While a task follows the tab, show the user that it does, unless another tab already has the note. */
export async function follow(tab, cfg) {
  if (current && current.tab !== tab) return;
  await start(cfg);
  if (current) return;
  const note = current = { tab, text: '', rules: [], target: null, last: null };
  tab.overlay = { end };
  note.stop = Watcher.of(tab).subscribe((s) => render(note, s));
}
Watcher.onArm = (tab, cfg) => { follow(tab, cfg).catch(() => {}); };

/** What a restarted daemon needs to show the same note again. */
export const saveNote = (tab) => (current?.tab === tab && (current.text || current.rules.length) ? { text: current.text, rules: current.rules, target: current.target } : null);

const matches = (m, s) => {
  const re = /^\/(.+)\/([a-z]*)$/.exec(m);
  try { return re ? new RegExp(re[1], re[2] || 'i').test(s) : s.toLowerCase().includes(m.toLowerCase()); } catch { return false; }
};

/** What to show for one page state: the rule for the question the user is in, else the default text, else (while
 *  the tab is followed) the small "following along" note. Clicking outside a field keeps the last note, unanchored. */
function render(note, s) {
  if (current !== note) return;
  if (!s.geo.shown) return send(note, { text: '' });
  if (s.focus) note.shownFor = s.focus.context;
  const body = note.rules.find((r) => matches(r.match, note.shownFor || ''))?.text || note.text;
  const foot = [s.secondsLeft != null && `⏱ ${clock(s.secondsLeft)} left`, s.focus?.words != null && `${s.focus.words} words`].filter(Boolean).join(' · ');
  if (body) return send(note, { text: body + (foot ? `\n${foot}` : ''), geo: s.focus?.geo || s.geo });
  if (note.tab.watcher?.armed) return send(note, { text: FOLLOWING + (foot ? ` · ${foot}` : ''), geo: s.geo, compact: true });
  if (!note.text && !note.rules.length) return end();   // only the "following along" note, and nobody follows any more
  send(note, { text: '' });
}

/** A note under one given element, measured by its own loop (refs need the tab's element resolution). */
function anchored(note, target, first) {
  const place = (geo) => { if (current === note) send(note, geo?.shown ? { text: note.text || note.rules[0]?.text || '', geo } : { text: '' }); };
  place(first);
  const timer = setInterval(() => { if (note.tab.gone) end(); else note.tab.onElement(target, MEASURE).then(place, () => {}); }, FOLLOW_MS);
  return () => clearInterval(timer);
}

/** Remove the note, if any. The window stays for the next one. */
function end() {
  if (!current) return;
  current.stop?.();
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
