// Working with the user: handoff, overlay, watch.
import { outsider, sleep, until } from './helpers.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acquire, call, human, rejectsWith, site, wsOf } from './setup.js';

test('handoff: the user gets the tab with a note, the task waits and may only look, and the user or the page ends it', async () => {
  const l = await acquire(1, 'needs-human');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  await assert.rejects(call(1, 'handoff', { lease: l }), rejectsWith('bad_args'), 'ask is needed to start');
  assert.match(await call(1, 'handoff', { lease: l, ask: 'Please tick Agree.', minutes: 0.05 }), /^Still waiting for the user \(0 min so far\) to: Please tick Agree\./);
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.title' }), '\u23F3 Needs you: form');
  assert.equal(await call(1, 'eval', { lease: l, js: '!!document.querySelector("[data-tabharbor-handoff]")' }), 'true');
  // The task may look but not act; the page's own scripts cannot reach the binding that reports the user's answer.
  await assert.rejects(call(1, 'click', { lease: l, target: '#agree' }), rejectsWith('with_user'));
  assert.equal(await call(1, 'eval', { lease: l, js: 'typeof __tabharborHandoff' }), 'undefined');
  // A page cannot press Done for the user: a synthetic click does not count.
  await call(1, 'eval', { lease: l, js: 'document.querySelector("[data-tabharbor-handoff]").click(); 1' });
  // The user presses Done (a real click, through a separate client, as a person would).
  const o = await outsider(wsOf('main'));
  const target = (await o.pages()).find((p) => p.url.includes('/form'));
  const { sessionId } = await o.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const waiting = call(1, 'handoff', { lease: l, minutes: 0.5 });
  const page = (expression) => o.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId).then((r) => r.result.value);
  assert.equal(await page('document.querySelector("[data-tabharbor-handoff]").shadowRoot'), null, 'the note is a closed shadow root');
  const box = await page('document.querySelector("[data-tabharbor-handoff]").getBoundingClientRect().toJSON()');
  for (const type of ['mousePressed', 'mouseReleased']) await o.send('Input.dispatchMouseEvent', { type, x: box.left + 40, y: box.bottom - 27, button: 'left', clickCount: 1 }, sessionId);
  assert.match(await waiting, /^The user pressed Done\. The tab is yours again, now on: form/);
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.title + "|" + !!document.querySelector("[data-tabharbor-handoff]")' }), 'form|false');
  assert.match(await call(1, 'click', { lease: l, target: '#agree' }), /clicked/);
  // A condition ends it too, and the note follows the user to every page the tab loads meanwhile.
  await call(1, 'handoff', { lease: l, ask: 'Go to the next page.', minutes: 0.05 });
  await o.send('Page.navigate', { url: `${site.url}/page?id=next` }, sessionId);
  await until(async () => (await call(1, 'eval', { lease: l, js: 'document.title' })) === '\u23F3 Needs you: page next', 5000, 'note on the next page');
  assert.match(await call(1, 'handoff', { lease: l, url: 'id=next', minutes: 0.05 }), /^Done: url "id=next" was reached\./);
  // cancel takes it back.
  await call(1, 'handoff', { lease: l, ask: 'Anything.', minutes: 0.05 });
  assert.match(await call(1, 'handoff', { lease: l, cancel: true }), /cancelled/);
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.title' }), 'page next');
  // A task that ends while the user still has the tab leaves it open for them, without the note.
  await call(1, 'handoff', { lease: l, ask: 'Keep this.', minutes: 0.05 });
  assert.match(await call(1, 'release', { lease: l }), /left open for the user: t1/);
  assert.equal(await page('document.title'), 'page next');
  await o.send('Target.closeTarget', { targetId: target.targetId });
  o.close();
  // The isolated browser is headless: nobody could see the note.
  const iso = await acquire(2, 'iso-handoff', { browser: 'isolated' });
  await call(2, 'tab_open', { lease: iso, url: `${site.url}/form` });
  if (!process.env.TH_HEADED) await assert.rejects(call(2, 'handoff', { lease: iso, ask: 'x', minutes: 0.05 }), rejectsWith('bad_args'));
  await call(2, 'release', { lease: iso });
});

test('overlay: needs text, clearing nothing is not an error, and a headless tab is refused', async () => {
  const l = await acquire(1, 'overlay', { browser: 'isolated' });
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  await assert.rejects(call(1, 'overlay', { lease: l }), rejectsWith('bad_args'));
  assert.match(await call(1, 'overlay', { lease: l, clear: true }), /nothing to remove/);
  // The isolated browser is headless: nobody could see the note. (Shown for real only with TH_HEADED, by hand.)
  if (!process.env.TH_HEADED) await assert.rejects(call(1, 'overlay', { lease: l, text: 'a hint' }), rejectsWith('bad_args'));
  await call(1, 'release', { lease: l });
});

test('overlay rules: each needs match and text', async () => {
  const l = await acquire(1, 'overlay-rules', { browser: 'isolated' });
  await call(1, 'tab_open', { lease: l, url: `${site.url}/quiz` });
  await assert.rejects(call(1, 'overlay', { lease: l, rules: [{ match: 'First' }] }), rejectsWith('bad_args'));
  await assert.rejects(call(1, 'overlay', { lease: l, rules: ['not an object'] }), rejectsWith('bad_args'));
  await call(1, 'release', { lease: l });
});

test('watch: questions as they appear, the field the user is in, timer alerts, a form sent, and the tab closing', async () => {
  const l = await acquire(1, 'watch');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/quiz` });
  const seen = [];
  // Events arrive over several calls; nothing is lost between them.
  const follow = async (re, label, extra = {}) => until(async () => { seen.push(await call(1, 'watch', { lease: l, timeoutMs: 1500, ...extra })); return re.test(seen.join('\n')); }, 10000, label);
  await follow(/question: "1\. First question"/, 'first question', { timer: '#timer', alertAt: [2] });
  await call(1, 'eval', { lease: l, js: 'const a = document.getElementById("a1"); a.focus(); a.value = "one two three"; 1' });
  await follow(/focus: "1\. First question" \(3 words so far\)/, 'focus with word count');
  await follow(/question: "2\. Second question"/, 'a question revealed later');
  await follow(/timer: 00:02 left/, 'timer alert');
  await follow(/timer: time is up/, 'time up');
  await call(1, 'click', { lease: l, target: '#send' });
  await follow(/sent: POST \/api → 200/, 'form sent');
  assert.match(seen.at(-1), /now: in "1\. First question"|now: 00:00 left/);
  // A watch that is waiting when the tab closes returns at once, with what the page last sent.
  const waiting = call(1, 'watch', { lease: l, timeoutMs: 30000 });
  await sleep(300);
  await call(1, 'tab_close', { lease: l });
  assert.match(await waiting, /gone: closed by its task; last page .*\/quiz; last form or request sent: POST \/api → 200/);
});

test('a url condition is matched before the "?": a sign-in page that carries the address to return to has not reached it', async () => {
  const { urlMatches } = await import('../src/wait.js');
  assert.equal(urlMatches('https://accounts.google.com/step?continue=https%3A%2F%2Fmail.google.com%2Fmail%2Fu%2F2%2F', 'mail.google.com/mail/u/2'), false);
  assert.equal(urlMatches('https://accounts.google.com/v3/signin?continue=https://mail.google.com/mail/u/2/?view=cm', 'mail.google.com/mail/u/2'), false);
  assert.equal(urlMatches('https://mail.google.com/mail/u/2/?view=cm', 'mail.google.com/mail/u/2'), true);
  assert.equal(urlMatches('https://x.test/list?tab=done', 'tab=done'), true, 'a part with = is meant for the query string');
  const l = await acquire(1, 'url-query');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/page?id=1&continue=https://mail.example.com/inbox` });
  await assert.rejects(call(1, 'wait', { lease: l, url: 'mail.example.com/inbox', timeoutMs: 600 }), (e) => e.code === 'timeout' && /only after the "\?"/.test(e.message));
  assert.match(await call(1, 'wait', { lease: l, url: '/page' }), /url contains/);
  await call(1, 'release', { lease: l });
});
