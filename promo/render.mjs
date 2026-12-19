// Renders promo/film frame by frame in a throwaway headless Chrome and pipes the frames to ffmpeg.
//
//   node promo/render.mjs --out film.mp4 [--fps 60] [--from 0] [--to 64] [--width 1920]
//   node promo/render.mjs --stills out-dir 16.5:logo 27:leases ...  [--scale 2]
//   node promo/render.mjs --cues cues.json
//
// ffmpeg must be on PATH. Each frame is drawn by the page's render(t), so output is identical on every run.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findChrome } from '../src/config.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf('--' + name); return i < 0 ? dflt : argv[i + 1]; };
const fps = +opt('fps', 60), from = +opt('from', 0), scale = +opt('scale', 1);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png' };

const server = http.createServer((q, s) => {
  const f = path.join(HERE, decodeURIComponent(q.url.split('?')[0]));
  if (!f.startsWith(HERE) || !fs.existsSync(f)) { s.writeHead(404); return s.end(); }
  s.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' }); s.end(fs.readFileSync(f));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'th-film-'));
const chrome = spawn(findChrome(), [`--user-data-dir=${profile}`, '--remote-debugging-port=0', '--headless=new', '--hide-scrollbars', '--no-first-run',
  '--force-color-profile=srgb', '--window-size=1920,1080', '--font-render-hinting=none', ...(process.env.CHROME_EXTRA ? process.env.CHROME_EXTRA.split(' ') : []), 'about:blank'], { stdio: 'ignore' });
let port;
for (let i = 0; i < 100 && !port; i++) { try { port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch { await new Promise((r) => setTimeout(r, 100)); } }
const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
let nextId = 0; const waiting = new Map();
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } });
const send = (method, params = {}) => new Promise((res, rej) => { const id = ++nextId; waiting.set(id, (m) => (m.error ? rej(new Error(method + ': ' + m.error.message)) : res(m.result))); ws.send(JSON.stringify({ id, method, params })); });
const evaluate = async (expression) => { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };

await send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: scale, mobile: false });
await send('Page.enable');
await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/film/index.html` });
for (let i = 0; i < 200; i++) { try { if (await evaluate('!!window.ready')) break; } catch {} await new Promise((r) => setTimeout(r, 100)); }
await evaluate('window.ready');
const duration = await evaluate('window.DURATION');
const frameAt = (t) => evaluate(`new Promise((r) => { render(${t}, ${Math.round(t * 60)}); requestAnimationFrame(() => requestAnimationFrame(() => r(1))); })`);
const FMT = process.env.SHOT_FMT || 'jpeg';
const shot = async (format = FMT) => Buffer.from((await send('Page.captureScreenshot', { format, quality: format === 'jpeg' ? 95 : undefined, fromSurface: true, optimizeForSpeed: format === 'jpeg' })).data, 'base64');
// Film grain makes every frame unique, which bloats GIFs and low-bitrate video; --nograin leaves it out.
if (argv.includes('--nograin')) await evaluate(`document.getElementById('grain').style.display = 'none'`);

try {
  if (opt('bench')) {
    for (const t of (opt('bench') === 'quick' ? [28, 48] : [3, 10, 17, 28, 35, 42, 48, 55, 61])) {
      let r = 0, f = 0, sh = 0;
      for (let i = 0; i < 6; i++) {
        const a = Date.now(); const inPage = await evaluate(`(() => { const s = performance.now(); render(${t + i / 60}); return performance.now() - s; })()`); r += inPage;
        const b = Date.now(); await frameAt(t + i / 60); f += Date.now() - b;
        const c = Date.now(); await shot(); sh += Date.now() - c;
      }
      console.log(`t=${t}  render ${(r / 6).toFixed(0)} ms  frame ${(f / 6).toFixed(0)} ms  screenshot ${(sh / 6).toFixed(0)} ms`);
    }
  } else if (opt('cues')) {
    fs.writeFileSync(opt('cues'), JSON.stringify({ duration, cues: await evaluate('window.CUES') }));
    console.log('cues →', opt('cues'));
  } else if (opt('stills')) {
    const dir = opt('stills'); fs.mkdirSync(dir, { recursive: true });
    const specs = argv.filter((a) => /^[\d.]+:[\w-]+$/.test(a));
    for (const s of specs) { const [t, name] = s.split(':'); await frameAt(+t); await frameAt(+t); fs.writeFileSync(path.join(dir, name + '.png'), await shot('png')); console.log('still', t, '→', name + '.png'); }
  } else {
    const out = opt('out', 'film.mp4'), to = +opt('to', duration), width = +opt('width', 1920);
    const vf = width !== 1920 * scale ? ['-vf', `scale=${width}:-2:flags=lanczos`] : [];
    const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-c:v', FMT === 'jpeg' ? 'mjpeg' : 'png', '-i', '-', ...vf,
      '-c:v', 'libx264', '-preset', opt('preset', 'slow'), '-crf', opt('crf', '14'), '-pix_fmt', 'yuv420p', '-tune', 'film', '-movflags', '+faststart', out], { stdio: ['pipe', 'inherit', 'inherit'] });
    const n = Math.round((to - from) * fps), t0 = Date.now();
    for (let i = 0; i < n; i++) {
      const t = from + i / fps;
      await frameAt(t);
      const buf = await shot();
      if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once('drain', r));
      if (i % 60 === 0) process.stdout.write(`\rframe ${i}/${n}  t=${t.toFixed(2)}s  ${((Date.now() - t0) / (i + 1)).toFixed(0)} ms/frame   `);
    }
    ff.stdin.end();
    await new Promise((r) => ff.on('exit', r));
    console.log(`\nvideo → ${out}`);
  }
} finally {
  ws.close(); chrome.kill(); server.close();
  setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch {} process.exit(0); }, 500);
}
