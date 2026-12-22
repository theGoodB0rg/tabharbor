// Handing a tab to the user for a step only they can do (a captcha, a sign-in, an approval, details the agent must
// not know), while the task keeps its lease and carries on afterwards.
//
// The tab is brought to the front with a note that says what is asked, the title gets a "Needs you" prefix, and a
// desktop notification goes out. The handoff ends when the user presses Done or "I can't do this" in the note, or
// when the page reaches the condition the agent gave (text, selector, url, as for wait). Until then the agent's own
// actions on the tab are refused (tools.js), so it never fights the user for the page, and the lease is not reclaimed
// for idleness (broker.js).
//
// The note lives in an isolated world, inside a closed shadow root: page scripts can neither reach its buttons nor
// call the binding that reports them, and only a real (trusted) click counts. So a page cannot press Done itself. It
// is re-created on every page the tab loads while the handoff lasts.
import { randomBytes } from 'node:crypto';
import { Err } from './errors.js';
import { notify } from './notify.js';
import { pause } from './call.js';
import { condition, met } from './wait.js';

const WORLD = 'tabharbor-handoff', BINDING = '__tabharborHandoff', PREFIX = '⏳ Needs you: ';

/** The handoff tool. A first call starts it (ask is required); later calls keep waiting; cancel ends it. Only the start
 *  takes a turn on the tab, after the calls sent before it: waiting for the user blocks neither reading nor cancel. */
export async function handoff(tab, p, cfg, lease) {
  if (p.cancel) {
    if (!tab.handoff) return 'This tab is not handed to the user; nothing to cancel.';
    await endHandoff(tab);
    return 'handoff cancelled: the note is gone and the tab is yours again.';
  }
  if (tab.isolated && cfg.isolated?.headless !== false) throw new Err('bad_args', 'The isolated browser is headless, so the user cannot see this tab. Hand off a tab of the user\'s Chrome instead (acquire without browser "isolated").');
  let h = tab.handoff;
  const ask = p.ask && String(p.ask).trim().slice(0, 300);
  if (h && ask && ask !== h.ask) { await endHandoff(tab); h = null; }   // a different request is a new handoff
  const cond = condition(p) ? { selector: p.selector, text: p.text, url: p.url, gone: !!p.gone } : null;
  if (!h) {
    if (!ask) throw new Err('bad_args', 'handoff needs "ask": what the user should do, in a sentence or two.');
    h = await tab.run(() => start(tab, lease, ask, cond, cfg));
  } else if (cond) h.cond = cond;
  const mins = Math.min(Math.max(Number(p.minutes) || 4, 0.05), 10);
  for (const deadline = Date.now() + mins * 60000; ;) {
    if (tab.gone) { tab.handoff = null; throw new Err('tab_gone', `The tab was closed while it was with the user (${tab.gone}), so the step was not finished there.`); }
    if (h.outcome) {
      await endHandoff(tab);
      await tab.refreshInfo();
      return h.outcome === 'done' ? `The user pressed Done. The tab is yours again, now on: ${tab.title}\n${tab.url}\nCheck the page before going on.`
        : `The user pressed "I can't do this": the step was not done. The tab is yours again, on: ${tab.title}\n${tab.url}\nAsk the user in your conversation how to proceed, or finish without it.`;
    }
    if (tab.handoff !== h) return 'The handoff was ended while this call waited: the tab is yours again, or was handed over with another request.';
    if (h.cond && await met(tab, h.cond)) {
      await endHandoff(tab);
      return `Done: ${condition(h.cond)} ${h.cond.gone ? 'is gone' : 'was reached'}. The tab is yours again, now on: ${tab.title}\n${tab.url}`;
    }
    if (Date.now() > deadline) {
      const waited = Math.round((Date.now() - h.started) / 60000);
      const unseen = h.notifyError ? ` The desktop notification could not be shown (${h.notifyError}), so the user may not have noticed: tell them in your conversation too.` : '';
      return `Still waiting for the user (${waited} min so far) to: ${h.ask}${unseen}\nCall handoff again (no arguments needed) to keep waiting, or handoff with cancel:true to take the tab back.`;
    }
    await pause(300);
  }
}

async function start(tab, lease, ask, cond, cfg) {
  const h = { id: randomBytes(6).toString('hex'), ask, cond, started: Date.now(), outcome: null, scriptId: null };
  if (!tab.handoffListening) {
    tab.handoffListening = true;
    tab.on('Runtime.bindingCalled', ({ name, payload }) => {
      if (name !== BINDING || !tab.handoff) return;
      try { const m = JSON.parse(payload); if (m.id === tab.handoff.id && (m.outcome === 'done' || m.outcome === 'declined')) tab.handoff.outcome = m.outcome; } catch {}
    });
  }
  tab.handoff = h;
  try {
    await tab.send('Runtime.addBinding', { name: BINDING, executionContextName: WORLD });
    const source = note(h.id, lease.task, ask);
    h.scriptId = (await tab.send('Page.addScriptToEvaluateOnNewDocument', { source, worldName: WORLD })).identifier;
    const { executionContextId } = await tab.send('Page.createIsolatedWorld', { frameId: tab.targetId, worldName: WORLD });
    await tab.send('Runtime.evaluate', { expression: source, contextId: executionContextId });
    await front(tab);
  } catch (e) { await endHandoff(tab); throw e; }
  if (cfg.notifyOnHandoff !== false) {
    notify(`Task "${lease.task}" needs you`, `${ask}\nThe tab is in front in Chrome, marked "Needs you".`).then((why) => { h.notifyError = why; });
  }
  return h;
}

/** Bring the tab to the front of its window, and the window back from the taskbar if it was minimized. */
async function front(tab) {
  await tab.send('Page.bringToFront').catch(() => {});
  const w = await tab.sendBrowser('Browser.getWindowForTarget', { targetId: tab.targetId }).catch(() => null);
  if (w?.bounds?.windowState === 'minimized') await tab.sendBrowser('Browser.setWindowBounds', { windowId: w.windowId, bounds: { windowState: 'normal' } }).catch(() => {});
}

/** End the handoff on this tab, if any: the note and the title prefix go, nothing is re-created on the next page. */
export async function endHandoff(tab) {
  const h = tab.handoff;
  if (!h) return;
  tab.handoff = null;
  if (tab.gone) return;
  if (h.scriptId) await tab.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: h.scriptId }).catch(() => {});
  await tab.send('Runtime.removeBinding', { name: BINDING }).catch(() => {});
  await tab.send('Runtime.evaluate', { expression: `(() => {
    document.documentElement.setAttribute('data-tabharbor-ended', ${JSON.stringify(h.id)});
    document.querySelectorAll('[data-tabharbor-handoff]').forEach((n) => n.remove());
    if (document.title.startsWith(${JSON.stringify(PREFIX)})) document.title = document.title.slice(${PREFIX.length});
  })()` }, 3000).catch(() => {});
}

/** The note, as a script for the isolated world. Kept present (a page may rebuild its body) and the title prefixed,
 *  until the daemon marks the document as ended. */
function note(id, task, ask) {
  return `(() => {
  if (window !== window.top) return;
  const ID = ${JSON.stringify(id)}, PREFIX = ${JSON.stringify(PREFIX)};
  const ended = () => document.documentElement.getAttribute('data-tabharbor-ended') === ID;
  const send = (outcome) => { try { ${BINDING}(JSON.stringify({ id: ID, outcome })); } catch {} };
  let host = null, card = null;
  function mount() {
    if (host?.isConnected || !document.documentElement) return;
    host = document.createElement('div');
    host.setAttribute('data-tabharbor-handoff', ID);
    host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;left:50%;top:12px;transform:translateX(-50%)';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = '<style>' +
      '.c{font:14px/1.4 system-ui,sans-serif;color:#1f2328;background:#fff8c5;border:2px solid #d4a72c;border-radius:10px;padding:10px 12px;box-shadow:0 6px 24px rgba(0,0,0,.25);max-width:520px;min-width:280px}' +
      '.w{font-weight:600;margin-bottom:4px}.a{white-space:pre-wrap;margin-bottom:8px}.r{display:flex;gap:8px;align-items:center}' +
      'button{font:inherit;border-radius:6px;border:1px solid #8c959f;background:#fff;padding:4px 10px;cursor:pointer}' +
      'button.d{background:#1f883d;border-color:#1a7f37;color:#fff;font-weight:600}button.m{margin-left:auto;padding:4px 8px}</style>' +
      '<div class="c"><div class="w"></div><div class="a"></div><div class="r"><button class="d">Done</button>' +
      '<button class="n">I can\\'t do this</button><button class="m" title="Move this note">\\u21C5</button></div></div>';
    card = root.querySelector('.c');
    root.querySelector('.w').textContent = 'Task ' + ${JSON.stringify(JSON.stringify(task))} + ' needs you';
    root.querySelector('.a').textContent = ${JSON.stringify(ask)};
    const on = (sel, fn) => root.querySelector(sel).addEventListener('click', (e) => { if (e.isTrusted) fn(); });
    const answer = (outcome) => { send(outcome); card.textContent = 'Thank you. The agent takes it from here.'; };
    on('.d', () => answer('done'));
    on('.n', () => answer('declined'));
    on('.m', () => { const top = host.style.top !== 'auto'; host.style.top = top ? 'auto' : '12px'; host.style.bottom = top ? '12px' : 'auto'; });
    (document.body || document.documentElement).appendChild(host);
  }
  function keep() {
    if (ended()) { host?.remove(); return clearInterval(timer); }
    mount();
    if (!document.title.startsWith(PREFIX)) document.title = PREFIX + document.title;
  }
  const timer = setInterval(keep, 1000);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', keep, { once: true }); else keep();
})()`;
}
