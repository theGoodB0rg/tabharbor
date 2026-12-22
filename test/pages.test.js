// Acting on pages that make it hard: frames, pages that never finish loading or change by themselves, file choosers.
import { TMP, outsider, sleep, until } from './helpers.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { acquire, call, site, wsOf } from './setup.js';

test('cross-origin iframe content is read in snapshots and driven through its own session', async () => {
  const l = await acquire(1, 'oopif', { browser: 'isolated' });
  const parent = `${site.url}/parent?src=${encodeURIComponent(site.altUrl + '/inner')}`;   // localhost child inside a 127.0.0.1 parent
  await call(1, 'tab_open', { lease: l, url: parent });
  await call(1, 'wait', { lease: l, ms: 600 });
  const snap = await call(1, 'snapshot', { lease: l, interactive: true });
  assert.match(snap, /cross-origin/, 'the iframe is marked cross-origin');
  const payRef = snap.match(/button "Pay now" \[ref=(e\d+)\]/);
  const cardRef = snap.match(/(?:textbox|searchbox) "Card number" \[ref=(e\d+)\]/);
  assert.ok(payRef && cardRef, `iframe controls should be in the snapshot:\n${snap}`);
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.querySelector("iframe").contentDocument === null ? "opaque" : "same"' }), 'opaque', 'the iframe really is cross-origin (opaque to the parent)');
  assert.match(await call(1, 'fill', { lease: l, target: cardRef[1], value: '4111 1111' }), /filled/);
  assert.match(await call(1, 'click', { lease: l, target: payRef[1] }), /^clicked e\d+\nOn the page now: title "paid"/, 'a mouse click reaches into the iframe, and what it did there is seen');
  const info = await call(1, 'inspect', { lease: l, target: payRef[1] });
  assert.match(info, /<button>/); assert.match(info, /inside an iframe/);
  await call(1, 'release', { lease: l });
});

test('a page that never finishes loading is usable at once; a file that is not shown is explained, not reported as loaded', async () => {
  const l = await acquire(1, 'loads');
  const t0 = Date.now();
  const opened = await call(1, 'tab_open', { lease: l, url: `${site.url}/slowload` });
  assert.ok(Date.now() - t0 < 6000, `tab_open took ${Date.now() - t0} ms`);
  assert.match(opened, /slow/);
  // A URL that names a file is fetched outside the browser, where no download manager sees it. A PDF is then shown in
  // the tab from that copy, so the user sees it and the agent is told where to read it.
  const pdf = await call(1, 'navigate', { lease: l, url: `${site.url}/doc.pdf` });
  assert.match(pdf, /is a file, not a page\. Tabharbor fetched it directly .+ and saved (.+doc\.pdf) \(1 kB, application\/pdf\)/);
  const saved = pdf.match(/and saved (.+doc\.pdf) \(/)[1];
  assert.equal(fs.readFileSync(saved, 'utf8'), '%PDF-1.4 statement');
  assert.match(pdf, /shown in the tab from that copy, in Chrome's own PDF viewer\. .+read .+doc\.pdf itself.+back returns to .*slowload/);
  assert.match(await call(1, 'eval', { lease: l, js: 'location.href' }), /^file:\/\/\/.+doc\.pdf$/);
  assert.match(await call(1, 'back', { lease: l }), /slowload/);
  assert.match(await call(1, 'navigate', { lease: l, url: `${site.url}/missing.pdf` }), /missing\.pdf$/m, 'an error answer is shown as a page');
  // A file the URL does not reveal is taken by the tab's interceptor before the browser gets it, named by its type, and shown.
  const pdf2 = await call(1, 'navigate', { lease: l, url: `${site.url}/getdoc` });
  assert.match(pdf2, /is a file \(application\/pdf, 1 kB\), not a page\. Tabharbor saved it to (.+getdoc\.pdf)\. It is shown in the tab/);
  assert.equal(fs.readFileSync(pdf2.match(/saved it to (.+getdoc\.pdf)\./)[1], 'utf8'), '%PDF-1.4 no extension');
  // A local PDF is opened in Chrome's viewer as it is: no copy is made.
  const before = fs.readdirSync(path.dirname(saved)).length;
  assert.match(await call(1, 'navigate', { lease: l, url: pathToFileURL(saved).href }), /doc\.pdf$/m);
  assert.equal(fs.readdirSync(path.dirname(saved)).length, before, 'nothing new was saved');
  assert.match(await call(1, 'eval', { lease: l, js: 'location.href' }), /^file:\/\/\/.+doc\.pdf$/);
  // A link to a file is fetched rather than clicked; a PDF is shown.
  await call(1, 'navigate', { lease: l, url: `${site.url}/dl` });
  await call(1, 'eval', { lease: l, js: `document.body.insertAdjacentHTML('beforeend', '<a id="pdflink" href="/doc.pdf">PDF</a>')` });
  assert.match(await call(1, 'click', { lease: l, target: '#pdflink' }), /^clicked #pdflink: it links to a file\. .+fetched it directly.+shown in the tab/);
  await call(1, 'back', { lease: l });
  // A plain click on an attachment link: saved the same way, and the task is told with its next call.
  const t1 = Date.now();
  const clicked = await call(1, 'click', { lease: l, target: '#link' });
  assert.ok(Date.now() - t1 < 4000, `click took ${Date.now() - t1} ms`);
  assert.match(clicked, /\/file was a file, not a page: Tabharbor saved it to .+report\.txt/);
  // Something outside the page (an outsider's interception, standing in for an extension) stops a page's response.
  const o = await outsider(wsOf('main'));
  const target = (await o.pages()).find((p) => p.url.includes('/dl'));
  const { sessionId } = await o.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  await o.send('Fetch.enable', { patterns: [{ urlPattern: '*id=stopped*', requestStage: 'Response' }] }, sessionId);
  o.onEvent = (m) => { if (m.method === 'Fetch.requestPaused') o.send('Fetch.failRequest', { requestId: m.params.requestId, errorReason: 'Aborted' }, sessionId); };
  await assert.rejects(call(1, 'navigate', { lease: l, url: `${site.url}/page?id=stopped` }), (e) => e.code === 'not_shown' && /still on .*\/dl/.test(e.message) && /something outside the page took it/.test(e.message));
  o.close();
  await call(1, 'release', { lease: l });
});

test('on a page that never finishes loading and changes by itself (Gmail), an ignored click says so at once; a real one does not', async () => {
  const l = await acquire(1, 'noisy');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/noisy` });
  const t0 = Date.now();
  assert.match(await call(1, 'click', { lease: l, target: '#dead' }), /No effect within 1 s.+beyond what it keeps doing by itself/);
  assert.ok(Date.now() - t0 < 4000, `the click took ${Date.now() - t0} ms; it must not wait for a load that never ends`);
  assert.doesNotMatch(await call(1, 'click', { lease: l, target: '#live' }), /No effect/);
  assert.match(await call(1, 'eval', { lease: l, js: 'location.hash' }), /thread/);
  await call(1, 'release', { lease: l });
});

test('a click that only sends a request names it, on a page that polls by itself; text is found across neighbouring elements', async () => {
  const l = await acquire(1, 'busy-save');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/busysave` });
  await sleep(800);   // the page has been polling for a while, as a real one has
  for (let i = 0; i < 2; i++) assert.match(await call(1, 'click', { lease: l, target: '#save' }), /^clicked #save\nThe page did not change; it made the page send: POST \/api 200\.$/);
  await call(1, 'navigate', { lease: l, url: `${site.url}/cells` });
  assert.match(await call(1, 'click', { lease: l, target: 'text=Ada Lovelace 10:32' }), /^clicked/);
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.title' }), 'opened');
  assert.match(await call(1, 'hover', { lease: l, target: '[role=gridcell]:has-text("Ada Lovelace 10:32 See you then")' }), /hovering/);
  await call(1, 'release', { lease: l });
});

test('frames of the same site: a selector that only matches inside one says how to reach it, and a chain reads, clicks and uploads there', async () => {
  const file = path.join(TMP, 'avatar.jpg'); fs.writeFileSync(file, 'jpg');
  const l = await acquire(1, 'frames');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/frames` });
  await until(() => call(1, 'eval', { lease: l, js: 'document.querySelectorAll("iframe")[1].contentDocument?.readyState === "complete"' }).then((v) => v === 'true'));
  await assert.rejects(call(1, 'click', { lease: l, target: '#pick' }), (e) => e.code === 'not_found' && e.message.includes('It is inside a frame: use "iframe[title=\\"picture\\"] >> #pick"'));
  await assert.rejects(call(1, 'wait', { lease: l, selector: '#pick', timeoutMs: 400 }), (e) => /it IS inside a frame.*iframe\[title=\\"picture\\"\] >> #pick/.test(e.message));
  assert.match(await call(1, 'wait', { lease: l, selector: 'iframe[title=picture] >> #pick' }), /is present/);
  // "iframe" alone matches both: the one read is named, and so is the other.
  const both = await call(1, 'snapshot', { lease: l, within: 'iframe' });
  assert.match(both, /2 frames match; this is match 1 \(iframe\[title="feedback"\]\)\. To read another, name it: iframe\[title="picture"\]\./);
  const dlg = await call(1, 'snapshot', { lease: l, within: 'iframe[title=picture] >> body' });
  assert.match(dlg, /Upload from Device/); assert.doesNotMatch(dlg, /Page feedback/);
  // The dialog's button opens a file chooser for a hidden input: the file goes through the chooser, or straight to the input.
  assert.match(await call(1, 'upload', { lease: l, target: 'iframe[title=picture] >> #pick', files: [file] }), /attached 1 file\(s\) through the file chooser/);
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.querySelectorAll("iframe")[1].contentDocument.title' }), 'got avatar.jpg');
  assert.match(await call(1, 'upload', { lease: l, target: 'iframe[title=picture] >> input[type=file]', files: [file] }), /attached 1 file\(s\) to/);
  await call(1, 'release', { lease: l });
});

test('upload through the button that opens a file chooser; a button that opens none says so', async () => {
  const file = path.join(TMP, 'cover.jpg'); fs.writeFileSync(file, 'jpg');
  const l = await acquire(1, 'chooser');
  await call(1, 'tab_open', { lease: l, url: `${site.url}/chooser` });
  assert.match(await call(1, 'upload', { lease: l, target: 'text=Upload file', files: [file] }), /through the file chooser that text=Upload file opened/);
  assert.equal(await call(1, 'eval', { lease: l, js: 'document.title' }), 'applied cover.jpg');
  await assert.rejects(call(1, 'upload', { lease: l, target: '#btn', files: [file, file] }), (e) => e.code === 'bad_args' && /takes one file/.test(e.message));
  await assert.rejects(call(1, 'upload', { lease: l, target: '#inert', files: [file] }), (e) => e.code === 'no_file_chooser' && /Nothing was attached|nothing was attached/.test(e.message));
  assert.match(await call(1, 'upload', { lease: l, target: '#decoy', files: [file] }), /attached 1 file\(s\) to #decoy/);
  await call(1, 'release', { lease: l });
});
