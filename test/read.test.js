// Reading pages and the audit log.
import { TMP } from './helpers.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { dispatch } from '../src/dispatch.js';
import { acquire, broker, call, rejectsWith, site } from './setup.js';

test('audit log: every call is recorded with its outcome; passwords and lease ids are not', async () => {
  const file = path.join(process.env.TABHARBOR_HOME, 'audit.log');
  const mark = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').length : 0;
  const l = await acquire(1, 'audited');
  // Before any tab exists the fill reaches no field, so its target decides: a password field's value is not logged.
  await assert.rejects(call(1, 'fill', { lease: l, target: 'input[type=password]', value: 'no-tab-secret' }), rejectsWith('no_tab'));
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  await call(1, 'snapshot', { lease: l, interactive: true });                       // read-only work is logged too
  await call(1, 'fill', { lease: l, target: '#name', value: 'Ada Lovelace' });
  await call(1, 'fill', { lease: l, target: '#pw', value: 'correct-horse-battery' });
  await call(1, 'eval', { lease: l, js: 'document.getElementById("pw").focus()' });
  await call(1, 'type', { lease: l, text: 'typed-secret' });
  // A field named for a one-time code is a secret field too; a credential written into eval code is masked.
  await call(1, 'eval', { lease: l, js: `document.body.insertAdjacentHTML('beforeend', '<input id="code" name="otp">'); 1` });
  await call(1, 'fill', { lease: l, target: '#code', value: '493817' });
  await call(1, 'eval', { lease: l, js: `({ user: 'ada', password: 'eval-secret-1' }).user` });
  await assert.rejects(call(1, 'click', { lease: l, target: '#nope' }), rejectsWith('not_found'));
  await assert.rejects(call(1, 'navigate', { lease: l, url: 'chrome://settings' }), rejectsWith('blocked_url'));
  await call(1, 'release', { lease: l });
  const text = fs.readFileSync(file, 'utf8').slice(mark), rows = text.trim().split('\n').map((x) => JSON.parse(x));
  const tools = rows.filter((r) => r.task === 'audited').map((r) => r.event || `${r.tool}:${r.ok ? 'ok' : r.error}`);
  assert.deepEqual(tools, ['lease acquired', 'acquire:ok', 'fill:no_tab', 'tab_open:ok', 'snapshot:ok', 'fill:ok', 'fill:ok', 'eval:ok', 'type:ok', 'eval:ok', 'fill:ok', 'eval:ok', 'click:not_found', 'navigate:blocked_url', 'lease ended', 'release:ok']);
  assert.match(text, /"value":"Ada Lovelace"/, 'ordinary input is recorded in full');
  assert.match(text, /"value":"\(secret field, 21 chars\)"/); assert.match(text, /"text":"\(secret field, 12 chars\)"/);
  assert.match(text, /"value":"\(secret field, 13 chars\)"/); assert.match(text, /"value":"\(secret field, 6 chars\)"/);
  assert.match(text, /password: '\(masked\)'/);
  assert.doesNotMatch(text, /correct-horse|typed-secret|no-tab-secret|493817|eval-secret-1/, 'secrets never reach the log');
  assert.doesNotMatch(text, new RegExp(l), 'full lease ids are credentials and are not logged');
  assert.ok(rows.every((r) => r.at && (r.event || typeof r.ms === 'number')));
  const fillRow = rows.find((r) => r.tool === 'fill' && r.ok);
  assert.equal(fillRow.tab, 't1'); assert.match(fillRow.url, /\/form$/);
});

// Several profiles in one running Chrome need real windows, so this runs only with TH_HEADED=1.
test('report_problem stores the description together with the task\'s recent audited actions', async () => {
  const file = path.join(process.env.TABHARBOR_HOME, 'problems.md');
  const l = await acquire(1, 'reporter');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  await assert.rejects(call(1, 'click', { lease: l, target: '#nope' }), rejectsWith('not_found'));
  assert.match(await call(1, 'report_problem', { lease: l, what: 'click said not_found for a button I can see', expected: 'the click to work' }), /recorded in/);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /task: reporter/); assert.match(text, /\*\*What happened:\*\* click said not_found/); assert.match(text, /\*\*Expected:\*\* the click to work/);
  assert.match(text, /click target="#nope".*→ not_found/, 'the failing action is in the attached trail');
  await call(1, 'release', { lease: l });
});

test('snapshot scoping and diffing cut tokens: within a region, and changes-only', async () => {
  const l = await acquire(1, 'snap');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  const full = await call(1, 'snapshot', { lease: l });
  const scoped = await call(1, 'snapshot', { lease: l, within: '#color' });
  assert.ok(scoped.length < full.length, 'within is smaller than the full page');
  assert.match(scoped, /\(within #color\)/); assert.match(scoped, /Red|Green/); assert.doesNotMatch(scoped, /Next page/);
  await call(1, 'snapshot', { lease: l });                                            // establish a baseline
  await call(1, 'eval', { lease: l, js: 'document.querySelector("h1,div,body").insertAdjacentHTML("afterbegin", "<button>Fresh Button</button>")' });
  const diff = await call(1, 'snapshot', { lease: l, changes: true });
  assert.match(diff, /changes since last snapshot/); assert.match(diff, /Fresh Button/); assert.doesNotMatch(diff, /Agree/);
  await call(1, 'release', { lease: l });
});

test('snapshot within: of several matches the first visible one with text is read, and iframes outside the region are left out', async () => {
  const l = await acquire(1, 'within');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  await call(1, 'eval', { lease: l, js: `document.body.insertAdjacentHTML('beforeend',
    '<div class="box"></div><iframe src="about:blank"></iframe><section><div class="box" hidden><p>Hidden text</p></div><div class="box"><p>Twenty results here</p></div></section>')` });
  const snap = await call(1, 'snapshot', { lease: l, within: '.box' });
  assert.match(snap, /3 elements match; this is match 3, the first that is visible and has text/);
  assert.match(snap, /Twenty results here/); assert.doesNotMatch(snap, /iframe|Hidden text/);
  assert.match(await call(1, 'snapshot', { lease: l, within: '.box >> nth=0' }), /this region is empty/);
  await call(1, 'release', { lease: l });
});

test('wait: a timeout says what the page did contain', async () => {
  const l = await acquire(1, 'wait');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  await call(1, 'eval', { lease: l, js: `for (let i = 0; i < 3; i++) document.body.append(document.createElement('yt-lockup'))` });
  await assert.rejects(call(1, 'wait', { lease: l, selector: 'ytd-video.card', timeoutMs: 300 }),
    (e) => e.code === 'timeout' && /matches 0 element/.test(e.message) && /\.card 0/.test(e.message) && /yt-lockup 3/.test(e.message));
  await assert.rejects(call(1, 'wait', { lease: l, text: 'NEXT PAGE', timeoutMs: 300 }), (e) => /different capitalisation/.test(e.message));
  await call(1, 'release', { lease: l });
});

test('eval returns uniform record arrays as compact rows, not repeated-key JSON', async () => {
  const l = await acquire(1, 'compact');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  const rows = await call(1, 'eval', { lease: l, js: '[{id:1,name:"Ada"},{id:2,name:"Bob"},{id:3,name:"Cy"}]' });
  assert.match(rows, /3 rows · columns \(tab-separated\): id, name/); assert.match(rows, /1\tAda/);
  assert.ok(!rows.includes('"id"'), 'keys are not repeated per row');
  assert.equal(await call(1, 'eval', { lease: l, js: '21+21' }), '42');                // scalars unchanged
  await call(1, 'release', { lease: l });
});

test('stats aggregate per-tool output tokens, latency and error rate from the audit log', async () => {
  const { Audit } = await import('../src/audit.js');
  const out = Audit.stats(path.join(process.env.TABHARBOR_HOME, 'audit.log'));
  assert.match(out, /calls,.*tasks,.*output tokens total/);
  assert.match(out, /tool\s+calls\s+err%\s+med ms\s+med tok/);
  assert.match(out, /\bsnapshot\b/); assert.match(out, /\beval\b/);
});

test('stats count an image at what a model pays for it, not its base64 length', async () => {
  const { imageTokens } = await import('../src/audit.js');
  const l = await acquire(1, 'img-cost');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/form` });
  const shot = await dispatch(broker, 1, 'screenshot', { lease: l });
  assert.ok(shot.image.length / 4 > 2 * 1600, 'as base64 text, even a simple page is several times the true cost');
  const row = fs.readFileSync(path.join(process.env.TABHARBOR_HOME, 'audit.log'), 'utf8').trim().split('\n').map((x) => JSON.parse(x)).findLast((x) => x.tool === 'screenshot');
  assert.ok(row.imgTokens > 100 && row.imgTokens <= 1600 && row.outTokens < 1700, `image counted as ${row.imgTokens} tokens`);
  // 1000x1000 is ~1333 tokens; 1263x8000 (a tall full page) is shrunk to fit, so ~1500, not millions.
  const png = (w, h) => { const b = Buffer.alloc(24); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b.toString('base64'); };
  assert.equal(imageTokens(png(1000, 1000)), 1334); assert.ok(imageTokens(png(1263, 8000)) < 1600);
  await call(1, 'release', { lease: l });
});

test('audit log: secrets an earlier version logged are masked when the daemon starts; ordinary text is kept', async () => {
  const { Audit } = await import('../src/audit.js');
  const file = path.join(TMP, 'old-audit.log');
  const rows = [
    { at: 'x', task: 't', tool: 'fill', args: { target: 'input[type=password]', value: 'old-secret-pw' }, ok: false, error: 'no_tab' },
    { at: 'x', task: 't', tool: 'fill', args: { target: '#name', value: 'Ada Lovelace' }, ok: true },
    { at: 'x', task: 't', tool: 'eval', args: { js: "fetch('/a', { headers: { Authorization: 'Bearer abcdefghijkl123' } })" }, ok: true },
    { at: 'x', task: 't', tool: 'fill', args: { target: '#pw', value: '(password field, 9 chars)' }, ok: true },
  ];
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  assert.equal(Audit.scrubFile(file), 2);
  const text = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /old-secret-pw|abcdefghijkl123/);
  assert.match(text, /"value":"\(secret field, 13 chars\)"/);
  assert.match(text, /"value":"Ada Lovelace"/);
  assert.match(text, /"value":"\(password field, 9 chars\)"/, 'a value masked by an earlier version is left as it was');
  assert.equal(Audit.scrubFile(file), 0, 'a second pass changes nothing');
});
