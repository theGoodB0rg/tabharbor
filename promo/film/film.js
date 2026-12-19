'use strict';
// Tabharbor trailer. Everything on screen is a pure function of time: render(t) draws frame t exactly, so the film is
// rendered frame by frame (promo/render.mjs) at any frame rate with no dropped frames, and the soundtrack is built
// from the same cue list (window.CUES). Terminal output and screenshots come from a real recorded session
// (promo/capture.mjs → promo/capture/session.json).

const W = 1920, H = 1080, DURATION = 64;
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const lin = (t, a, b) => clamp((t - a) / (b - a));
const mix = (a, b, k) => a + (b - a) * k;
const E = {
  lin: (x) => x,
  out3: (x) => 1 - (1 - x) ** 3,
  in3: (x) => x ** 3,
  inOut: (x) => (x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2),
  outExpo: (x) => (x >= 1 ? 1 : 1 - 2 ** (-10 * x)),
  inExpo: (x) => (x <= 0 ? 0 : 2 ** (10 * x - 10)),
  inOutExpo: (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x < 0.5 ? 2 ** (20 * x - 10) / 2 : (2 - 2 ** (-20 * x + 10)) / 2),
  outBack: (x) => { const c1 = 1.7, c3 = c1 + 1; return 1 + c3 * (x - 1) ** 3 + c1 * (x - 1) ** 2; },
};
/** Keyframes [[time, value, ease?], …]; value may be a number or an array of numbers. */
function kf(t, keys) {
  if (t <= keys[0][0]) return keys[0][1];
  for (let i = 1; i < keys.length; i++) {
    if (t <= keys[i][0]) {
      const [t0, v0] = keys[i - 1], [t1, v1, e] = keys[i];
      const k = (e || E.inOut)((t - t0) / (t1 - t0));
      return Array.isArray(v0) ? v0.map((x, j) => mix(x, v1[j], k)) : mix(v0, v1, k);
    }
  }
  return keys[keys.length - 1][1];
}
/** Window envelope: 0 before a, rises over fadeIn, holds, falls over fadeOut ending at b. */
const env = (t, a, b, fi = 0.4, fo = 0.4, ei = E.out3, eo = E.inOut) => Math.min(ei(lin(t, a, a + fi)), 1 - eo(lin(t, b - fo, b)));
function rng(seed) { let s = seed >>> 0; return () => { s = (s + 0x6D2B79F5) >>> 0; let x = s; x = Math.imul(x ^ (x >>> 15), x | 1); x ^= x + Math.imul(x ^ (x >>> 7), x | 61); return ((x ^ (x >>> 14)) >>> 0) / 4294967296; }; }
/** Smooth deterministic wobble in [-1, 1]. */
const wob = (t, seed) => Math.sin(t * 1.7 + seed * 12.9) * 0.6 + Math.sin(t * 3.1 + seed * 4.3) * 0.3 + Math.sin(t * 7.3 + seed) * 0.1;
const hash = (n) => { const x = Math.sin(n * 127.1) * 43758.5453; return x - Math.floor(x); };

const $ = (s) => document.querySelector(s);
function el(tag, cls, parent, html) { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; parent?.appendChild(e); return e; }
/** Style setter that skips unchanged values (keeps per-frame work small). */
function S(e, props) { const c = e._c || (e._c = {}); for (const k in props) { const v = props[k]; if (c[k] !== v) { c[k] = v; if (k.startsWith('--')) e.style.setProperty(k, v); else e.style[k] = v; } } }
const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

const AMBER = '#ffbe55';
const AG = {
  claude: { name: 'Claude Code', color: '#a08bff', task: 'reconcile-invoices', col: 0 },
  codex: { name: 'Codex', color: '#3ad8ff', task: 'update-crm', col: 1 },
  gemini: { name: 'Gemini CLI', color: '#ff6f91', task: 'find-flights', col: 2 },
};
const SITES = {
  ledgerly: { title: 'Invoices · Ledgerly', host: 'ledgerly.localhost', path: '/ledgerly' },
  pipewave: { title: 'Deals · Pipewave CRM', host: 'pipewave.localhost', path: '/pipewave' },
  skyroute: { title: 'Skyroute · Find flights', host: 'skyroute.localhost', path: '/skyroute' },
};
const SHOT = (n) => `../capture/${n}.png`;
const K = 560 / 1422; // screenshot pixels → card pixels

// ---------------------------------------------------------------------------------------------------------------
// Cue list for the soundtrack.
const CUES = [];
const cue = (t, type, v = 1) => CUES.push({ t: +t.toFixed(4), type, v });
window.CUES = CUES;
window.DURATION = DURATION;

// ---------------------------------------------------------------------------------------------------------------
// Kinetic text: per-character reveal with blur, rise and tracking.
function kinetic(parent, segs, o) {
  const box = el('div', 'kt ' + (o.font || 'display'), parent);
  S(box, { left: o.x + 'px', top: o.y + 'px', fontSize: o.size + 'px', letterSpacing: (o.spacing || 0) + 'em', color: o.color || '#fff',
    fontVariationSettings: `"wght" ${o.weight || 400}, "wdth" ${o.wdth || 100}`, fontWeight: o.fw || 'normal',
    transform: o.align === 'left' ? 'none' : 'translateX(-50%)', textShadow: o.shadow || 'none', lineHeight: 1 });
  const chars = [];
  for (const [text, color, extra] of (typeof segs === 'string' ? [[segs]] : segs)) {
    for (const ch of text) { const c = el('span', 'ch', box); c.textContent = ch === ' ' ? '\u00a0' : ch; if (color) c.style.color = color; if (extra) c.style.cssText += extra; chars.push(c); }
  }
  return {
    box, chars,
    render(t, tin, tout, p = {}) {
      const st = p.stagger ?? 0.03, dur = p.dur ?? 0.7, rise = p.rise ?? 28, blur = p.blur ?? 14;
      if (t < tin - 0.05 || t > tout + 0.8) { S(box, { display: 'none' }); return; }
      S(box, { display: 'block' });
      const ko = E.inOut(lin(t, tout, tout + (p.out ?? 0.55)));
      chars.forEach((c, i) => {
        const order = p.fromCenter ? Math.abs(i - (chars.length - 1) / 2) : i;
        const k = E.out3(lin(t, tin + order * st, tin + order * st + dur));
        const op = k * (1 - ko);
        S(c, { opacity: op.toFixed(3), transform: `translate3d(0,${((1 - k) * rise - ko * 18).toFixed(2)}px,0)`, filter: `blur(${((1 - k) * blur + ko * 10).toFixed(2)}px)` });
      });
      if (p.track) S(box, { letterSpacing: (p.track[0] + (p.track[1] - p.track[0]) * E.outExpo(lin(t, tin, tin + (p.trackDur || 2)))).toFixed(4) + 'em' });
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Background: fog, lighthouse beam, dust.
const bg = $('#bg').getContext('2d');
const fogTex = [];
function makeFog(seed, size = 512, scale = 6) {
  const r = rng(seed), g = []; const N = scale + 1;
  for (let i = 0; i < N * N; i++) g.push(r());
  const at = (x, y) => g[(y % scale) * N + (x % scale)];
  const c = document.createElement('canvas'); c.width = c.height = size;
  const cx = c.getContext('2d'), img = cx.createImageData(size, size);
  const sm = (x) => x * x * (3 - 2 * x);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let v = 0, amp = 0.55, f = 1;
    for (let o = 0; o < 5; o++) {
      const fx = (x / size) * scale * f, fy = (y / size) * scale * f;
      const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = sm(fx - x0), ty = sm(fy - y0);
      const a = at(x0, y0), b = at(x0 + 1, y0), c2 = at(x0, y0 + 1), d = at(x0 + 1, y0 + 1);
      v += amp * mix(mix(a, b, tx), mix(c2, d, tx), ty); amp *= 0.5; f *= 2;
    }
    const q = Math.pow(clamp(v - 0.18), 1.6) * 255, i = (y * size + x) * 4;
    img.data[i] = img.data[i + 1] = img.data[i + 2] = 255; img.data[i + 3] = q;
  }
  cx.putImageData(img, 0, 0); return c;
}
const dust = (() => { const r = rng(7); return Array.from({ length: 260 }, () => ({ x: r() * W, y: r() * H, z: 0.3 + r() * 0.7, s: r() * 6.28, sz: 0.6 + r() * 1.8 })); })();
// Beams are drawn at quarter resolution: upscaling softens them for free (no blur filter, which is slow in software).
const BQ = 0.25;
const beamLayer = document.createElement('canvas'); beamLayer.width = W * BQ; beamLayer.height = H * BQ; const bl = beamLayer.getContext('2d'); bl.scale(BQ, BQ);

function drawBackground(t, p) {
  // base
  const g = bg.createRadialGradient(960, 480, 50, 960, 540, 1250);
  g.addColorStop(0, p.base0); g.addColorStop(1, p.base1);
  bg.globalCompositeOperation = 'source-over'; bg.globalAlpha = 1; bg.fillStyle = g; bg.fillRect(0, 0, W, H);
  // fog
  bg.globalCompositeOperation = 'lighter';
  fogTex.forEach((tex, i) => {
    const sp = [14, -9, 6][i], sz = [2200, 2600, 3000][i];
    const ox = ((t * sp + i * 400) % sz + sz) % sz;
    bg.globalAlpha = p.fog * [0.07, 0.05, 0.04][i];
    for (let k = -1; k <= 1; k++) bg.drawImage(tex, -ox + k * sz, -300 + Math.sin(t * 0.1 + i) * 60, sz, sz);
  });
  // tint wash
  if (p.wash) { bg.globalAlpha = p.wash.a; const w = bg.createRadialGradient(p.wash.x, p.wash.y, 0, p.wash.x, p.wash.y, p.wash.r); w.addColorStop(0, p.wash.c); w.addColorStop(1, 'rgba(0,0,0,0)'); bg.fillStyle = w; bg.fillRect(0, 0, W, H); }
  // beams (volumetric: fog lit inside a wedge)
  for (const b of p.beams || []) {
    if (b.i <= 0.001) continue;
    bl.globalCompositeOperation = 'source-over'; bl.clearRect(0, 0, W, H);
    bl.globalAlpha = 1;
    fogTex.forEach((tex, i) => { const ox = (t * [30, -22, 12][i]) % 1800; bl.globalAlpha = 0.9; bl.drawImage(tex, -ox, -200, 2400, 2400); bl.drawImage(tex, -ox + 2400, -200, 2400, 2400); });
    bl.globalAlpha = 0.55; bl.fillStyle = '#fff'; bl.fillRect(0, 0, W, H);
    bl.globalCompositeOperation = 'destination-in'; bl.globalAlpha = 1;
    const len = 3000, a0 = b.a - b.w, a1 = b.a + b.w;
    const rg = bl.createRadialGradient(b.x, b.y, 0, b.x, b.y, b.len || 2200);
    rg.addColorStop(0, 'rgba(255,255,255,1)'); rg.addColorStop(0.25, 'rgba(255,255,255,.55)'); rg.addColorStop(1, 'rgba(255,255,255,0)');
    bl.fillStyle = rg; bl.beginPath(); bl.moveTo(b.x, b.y);
    bl.lineTo(b.x + Math.cos(a0) * len, b.y + Math.sin(a0) * len); bl.lineTo(b.x + Math.cos(a1) * len, b.y + Math.sin(a1) * len); bl.closePath(); bl.fill();
    // soften the wedge edges
    bl.globalCompositeOperation = 'source-in'; bl.fillStyle = b.c || 'rgba(255,214,150,1)'; bl.fillRect(0, 0, W, H);
    bg.globalAlpha = b.i * 0.85; bg.imageSmoothingQuality = 'high'; bg.drawImage(beamLayer, 0, 0, W, H);
  }
  // lamp bloom
  if (p.lamp && p.lamp.i > 0) {
    const L = p.lamp; bg.globalAlpha = L.i;
    for (const [r, a] of [[420, 0.18], [160, 0.45], [40, 1]]) { const lg = bg.createRadialGradient(L.x, L.y, 0, L.x, L.y, r); lg.addColorStop(0, `rgba(255,220,160,${a})`); lg.addColorStop(1, 'rgba(255,180,80,0)'); bg.fillStyle = lg; bg.fillRect(L.x - r, L.y - r, r * 2, r * 2); }
  }
  // dust
  bg.fillStyle = '#ffe3b8';
  for (const d of dust) {
    const x = (d.x + t * 12 * d.z + Math.sin(t * 0.3 + d.s) * 20) % W, y = (d.y - t * 6 * d.z + H) % H;
    let lit = 0.15;
    for (const b of p.beams || []) { const ang = Math.atan2(y - b.y, x - b.x); let da = Math.abs(((ang - b.a + Math.PI * 3) % (Math.PI * 2)) - Math.PI); lit += b.i * clamp(1 - da / (b.w * 1.3)) * 0.9; }
    bg.globalAlpha = clamp(lit * p.dust * (0.5 + 0.5 * Math.sin(t * 2 + d.s)));
    bg.fillRect(x, y, d.sz * d.z, d.sz * d.z);
  }
  bg.globalAlpha = 1; bg.globalCompositeOperation = 'source-over';
}

// grain
const grainCtx = $('#grain').getContext('2d');
const grainTiles = Array.from({ length: 6 }, (_, k) => {
  const c = document.createElement('canvas'); c.width = c.height = 256; const x = c.getContext('2d'); const d = x.createImageData(256, 256); const r = rng(100 + k);
  for (let i = 0; i < d.data.length; i += 4) { const v = 128 + (r() - 0.5) * 110; d.data[i] = d.data[i + 1] = d.data[i + 2] = v; d.data[i + 3] = 255; }
  x.putImageData(d, 0, 0); return c;
});
function drawGrain(frame) {
  const tile = grainTiles[frame % grainTiles.length]; const ox = (frame * 37) % 256, oy = (frame * 91) % 256;
  grainCtx.setTransform(1, 0, 0, 1, -ox, -oy); grainCtx.fillStyle = grainCtx.createPattern(tile, 'repeat'); grainCtx.fillRect(0, 0, W + 256, H + 256); grainCtx.setTransform(1, 0, 0, 1, 0, 0);
}

// ---------------------------------------------------------------------------------------------------------------
// Builders
const screen = $('#screen'), world = $('#world');

function browserCard(parent, activeSite, color, tabsList) {
  const b = el('div', 'browser', parent);
  const tabs = el('div', 'tabs', b);
  const tabEls = tabsList.map(([site, c]) => { const tb = el('div', 'tab', tabs); el('span', 'bar', tb).style.background = c; el('span', 'dot', tb).style.background = c; const ttl = el('span', '', tb, 'New Tab'); return { tb, ttl, site }; });
  const url = el('div', 'url', b);
  el('span', '', url, '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#8a93ab" stroke-width="2.4"><path d="M15 18l-6-6 6-6"/></svg><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#5c6480" stroke-width="2.4"><path d="M9 18l6-6-6-6"/></svg>');
  const box = el('div', 'box', url, 'about:blank');
  const content = el('div', 'content', b); content.style.background = '#1b1f2b';
  return { b, tabEls, box, content, imgs: [], fx: [] };
}
function addShots(card, list) { // list: [[t, name], …]
  for (const [t, name] of list) { const im = el('img', '', card.content); im.src = SHOT(name); im.style.opacity = 0; card.imgs.push({ t, im }); }
}
function renderShots(card, t) {
  for (const { t: t0, im } of card.imgs) S(im, { opacity: E.out3(lin(t, t0, t0 + 0.22)).toFixed(3) });
}
function ripple(card, t0, x, y, color, kind = 'click') {
  const r = el('div', '', card.content); r.style.cssText = `position:absolute;left:${x * K}px;top:${y * K}px;width:0;height:0;`;
  const ring = el('div', '', r); const dot = el('div', '', r);
  card.fx.push({ t0, ring, dot, color, kind, x, y });
}
function renderRipples(card, t) {
  for (const f of card.fx) {
    const k = lin(t, f.t0, f.t0 + 0.7);
    if (t < f.t0 || k >= 1) { S(f.ring, { display: 'none' }); S(f.dot, { display: 'none' }); continue; }
    const R = f.kind === 'click' ? 8 + E.out3(k) * 46 : 0;
    if (f.kind === 'click') {
      S(f.ring, { display: 'block', position: 'absolute', left: -R + 'px', top: -R + 'px', width: R * 2 + 'px', height: R * 2 + 'px', borderRadius: '50%', border: `3px solid ${f.color}`, opacity: (1 - k).toFixed(3), boxShadow: `0 0 20px ${f.color}` });
      S(f.dot, { display: 'block', position: 'absolute', left: '-7px', top: '-7px', width: '14px', height: '14px', borderRadius: '50%', background: f.color, opacity: (1 - E.in3(k)).toFixed(3) });
    }
  }
}
function focusBox(card, t0, t1, x, y, w, h, color) {
  const f = el('div', '', card.content); f.style.cssText = `position:absolute;left:${x * K}px;top:${y * K}px;width:${w * K}px;height:${h * K}px;border-radius:6px;border:2px solid ${color};box-shadow:0 0 18px ${color};opacity:0`;
  card.fx.push({ t0, t1, box: f, kind: 'focus', ring: el('i'), dot: el('i') });
}

function terminal(parent, agent) {
  const tm = el('div', 'term', parent);
  const hd = el('div', 'hd', tm);
  el('span', '', hd, `<svg width="12" height="12"><circle cx="6" cy="6" r="6" fill="${agent.color}"/></svg>`);
  el('span', 'who', hd, agent.name).style.color = agent.color;
  el('span', 'task', hd, agent.task);
  const state = el('span', 'state', hd, 'IDLE');
  const bd = el('div', 'bd', tm);
  return { tm, bd, state, entries: [], last: '' };
}
const RATE = 46; // characters typed per second
/** One command and its output on a terminal. Returns the time its output appears. */
function say(term, agent, t, cmd, out = [], o = {}) {
  const typeDur = Math.min(o.maxType ?? 1.1, cmd.length / RATE);
  const tOut = t + typeDur + (o.lag ?? 0.2);
  term.entries.push({ t, cmd, out, typeDur, tOut, cls: o.cls || 'out', color: agent.color, sys: o.sys });
  if (!o.sys) for (let i = 0; i < cmd.length; i += 2) cue(t + (i / cmd.length) * typeDur, 'key', 0.6 + hash(t * 100 + i) * 0.4);
  cue(tOut, o.cls === 'err' ? 'error' : 'out');
  return tOut;
}
function renderTerm(term, t) {
  let html = '';
  for (const e of term.entries) {
    if (t < e.t) break;
    if (e.sys) { html += `<div class="ln ${e.cls}">${esc(e.cmd)}</div>`; continue; }
    const n = Math.floor(clamp((t - e.t) / e.typeDur) * e.cmd.length);
    const typing = t < e.t + e.typeDur + 0.05;
    const blink = typing || Math.floor(t * 2.4) % 2 === 0;
    html += `<div class="ln cmd"><span class="p" style="color:${e.color}">›</span> ${esc(e.cmd.slice(0, n))}${typing ? `<span class="cur" style="background:${e.color}"></span>` : ''}</div>`;
    if (t >= e.tOut) e.out.forEach((line, i) => { if (t >= e.tOut + i * 0.05) html += `<div class="ln ${e.cls}">${esc(line)}</div>`; });
  }
  if (html !== term.last) { term.bd.innerHTML = html; term.last = html; }
}

// ---------------------------------------------------------------------------------------------------------------
// Scene objects (built once data is loaded)
let F = null;
window.ready = (async () => {
  const session = await (await fetch('../capture/session.json')).json();
  const row = (agent, tool, n = 0) => session.filter((r) => r.agent === agent && r.tool === tool)[n];
  const lines = (r) => r.text.split('\n').map((s) => s.trimEnd()).filter(Boolean);
  for (const s of [11, 23, 37]) fogTex.push(makeFog(s));

  // ---- S1: cold open text
  const s1a = kinetic(screen, 'Every AI agent wants a browser.', { x: 960, y: 500, size: 66, weight: 300, wdth: 100, spacing: 0.02 });
  const s1b = kinetic(screen, [['Yours. ', AMBER], ['Signed in. Right now.']], { x: 960, y: 500, size: 66, weight: 300, spacing: 0.02 });

  // ---- S2: chaos
  const chaosWrap = el('div', '', screen); chaosWrap.style.cssText = 'position:absolute;left:960px;top:525px;width:560px;height:381px;';
  const chaos = browserCard(chaosWrap, null, '#fff', [['ledgerly', '#ff5a6e'], ['pipewave', '#ff5a6e'], ['skyroute', '#ff5a6e']]);
  const chaosShots = ['ledgerly-0', 'pipewave-0', 'skyroute-0', 'ledgerly-1', 'pipewave-1', 'skyroute-1', 'skyroute-2', 'pipewave-2', 'ledgerly-2'];
  const chaosImgs = chaosShots.map((n) => { const im = el('img', '', chaos.content); im.src = SHOT(n); im.style.opacity = 0; return im; });
  const swaps = []; { let tt = 9.0, gap = 0.5; while (tt < 14.55) { swaps.push(tt); tt += gap; gap = Math.max(0.085, gap * 0.86); } }
  swaps.forEach((s, i) => cue(s, 'glitch', 0.4 + 0.6 * (i / swaps.length)));
  const cursorSvg = (c) => `<svg width="30" height="34" viewBox="0 0 30 34"><path d="M2 2 L2 28 L9 21 L14 32 L19 30 L14 19 L24 19 Z" fill="${c}" stroke="#05070d" stroke-width="2" stroke-linejoin="round"/></svg>`;
  const crowd = [['Claude Code', AG.claude.color], ['Codex', AG.codex.color], ['Gemini CLI', AG.gemini.color], ['OpenCode', '#b8f15a']].map(([n, c], i) => {
    const e = el('div', 'cursor', screen, cursorSvg(c)); const p = el('div', 'pill', e, n); p.style.background = c; return { e, i, c };
  });
  const starts = [[-200, 200], [2100, 160], [-180, 980], [2100, 1000]];
  const homes = [[700, 380], [1250, 330], [760, 700], [1180, 690]];
  const chips = [[9.6, 'Codex navigated your tab away', 1290, 250], [10.5, 'Gemini CLI typed into the wrong form', 380, 760], [11.4, 'OpenCode closed a tab that was in use', 1230, 800], [12.3, 'Which agent is signed in where?', 300, 300]]
    .map(([t, txt, x, y]) => { const c = el('div', 'chip', screen, `<b style="color:#ff6b7f">⚠</b>&nbsp; ${txt}`); cue(t, 'chip'); return { t, c, x, y }; });
  const s2a = kinetic(screen, 'One browser.', { x: 110, y: 430, size: 58, weight: 600, wdth: 85, align: 'left' });
  const s2b = kinetic(screen, 'Every agent.', { x: 110, y: 500, size: 58, weight: 600, wdth: 85, align: 'left' });
  const s2c = kinetic(screen, 'Collisions.', { x: 960, y: 470, size: 170, weight: 800, wdth: 75, color: '#ff4d64', shadow: '0 0 60px rgba(255,40,70,.6)' });

  // ---- S3 / S9: logo
  const logo = el('div', '', screen); logo.style.cssText = 'position:absolute;left:0;top:0;width:1920px;height:1080px;';
  const mark = el('div', '', logo, `<svg width="300" height="130" viewBox="0 0 300 130" style="overflow:visible">
    <defs><linearGradient id="hg" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#ffd58a"/><stop offset="1" stop-color="#ff9e3d"/></linearGradient>
    <filter id="glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="5" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs>
    <path id="hull" d="M40 112 L78 40 Q84 28 98 28 L202 28 Q216 28 222 40 L260 112" fill="none" stroke="url(#hg)" stroke-width="7" stroke-linecap="round" stroke-linejoin="round" filter="url(#glow)" pathLength="1" stroke-dasharray="1 1"/>
    <path id="base" d="M10 112 L290 112" stroke="url(#hg)" stroke-width="7" stroke-linecap="round" filter="url(#glow)" pathLength="1" stroke-dasharray="1 1"/>
    <path id="win" d="M128 112 L128 78 Q128 66 140 66 L160 66 Q172 66 172 78 L172 112" fill="none" stroke="url(#hg)" stroke-width="6" stroke-linecap="round" filter="url(#glow)" pathLength="1" stroke-dasharray="1 1"/></svg>`);
  mark.style.cssText = 'position:absolute;left:810px;top:342px;width:300px;height:130px;';
  const lampDot = el('div', '', logo); lampDot.style.cssText = 'position:absolute;left:946px;top:358px;width:28px;height:28px;border-radius:50%;background:radial-gradient(circle,#fff 0,#ffe2a8 45%,rgba(255,190,85,0) 72%);';
  const word = kinetic(logo, [['TAB', '#ffffff'], ['HARBOR', '#ffd08a']], { x: 975, y: 520, size: 132, weight: 600, wdth: 100, spacing: 0.3, shadow: '0 0 50px rgba(255,190,85,.35)' });
  const tag = kinetic(logo, [['One logged-in Chrome.   '], ['Many AI agents.   '], ['No collisions.', AMBER]], { x: 960, y: 690, size: 34, weight: 300, spacing: 0.04, color: '#c9d0e2' });
  const urlLine = kinetic(logo, 'github.com/theGoodB0rg/tabharbor', { x: 960, y: 772, size: 30, font: 'mono', color: '#e9edf7', spacing: 0.02 });
  const urlRule = el('div', '', logo); urlRule.style.cssText = 'position:absolute;left:660px;top:820px;width:600px;height:2px;background:linear-gradient(90deg,transparent,#ffbe55,transparent);transform-origin:50% 50%;';
  const facts = kinetic(logo, 'MCP server + CLI   ·   zero dependencies   ·   Node 22+', { x: 960, y: 852, size: 21, weight: 400, spacing: 0.16, color: '#8a93ab' });

  // ---- S4–S7: three columns in the world
  const allTabs = (activeColor) => [['ledgerly', AG.claude.color], ['pipewave', AG.codex.color], ['skyroute', AG.gemini.color]];
  const cols = {};
  for (const [key, a] of Object.entries(AG)) {
    const c = el('div', 'col', world); c.style.left = (60 + a.col * 620) + 'px'; c.style.top = '232px'; c.style.height = '780px';
    const card = browserCard(c, null, a.color, allTabs());
    card.b.style.boxShadow = `0 30px 80px rgba(0,0,0,.6), 0 0 0 1px rgba(255,255,255,.08), 0 0 60px ${a.color}33`;
    const tether = el('div', 'tether', c); tether.style.cssText += `top:381px;height:39px;background:linear-gradient(${a.color},${a.color}55);box-shadow:0 0 12px ${a.color}`;
    const badge = el('div', 'badge', c, `LEASE · ${a.task}`); badge.style.cssText += `top:387px;color:${a.color};border:1px solid ${a.color}88;`;
    const term = terminal(c, a); term.tm.style.top = '420px';
    const ghost = el('div', '', c); ghost.style.cssText = `position:absolute;left:0;top:0;width:560px;height:381px;border-radius:12px;border:2px dashed ${a.color}aa;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:6px;font-size:20px;color:${a.color};opacity:0;`;
    cols[key] = { c, card, term, tether, badge, a, ghost };
  }
  const site = { claude: 'ledgerly', codex: 'pipewave', gemini: 'skyroute' };
  for (const [key, cl] of Object.entries(cols)) cl.card.tabEls.forEach((te) => { if (te.site === site[key]) te.tb.classList.add('on'); });

  // Terminal scripts (real output, retimed for the film)
  const C = cols.claude, X = cols.codex, G = cols.gemini;
  const acq = (r) => [lines(r)[0], 'owns only the tabs it opens'];
  const opened = (r) => [`${lines(r)[0]} · ${lines(r)[1]}`];
  const tabOpenTimes = {};
  const T = {};
  T.cAcq = say(C.term, AG.claude, 21.7, 'acquire  task:"reconcile-invoices"', acq(row('Claude Code', 'acquire')));
  T.xAcq = say(X.term, AG.codex, 21.95, 'acquire  task:"update-crm"', acq(row('Codex', 'acquire')));
  T.gAcq = say(G.term, AG.gemini, 22.2, 'acquire  task:"find-flights"', acq(row('Gemini CLI', 'acquire')));
  tabOpenTimes.claude = say(C.term, AG.claude, 23.0, 'tab_open  http://ledgerly.localhost/ledgerly', opened(row('Claude Code', 'tab_open')));
  tabOpenTimes.codex = say(X.term, AG.codex, 23.25, 'tab_open  http://pipewave.localhost/pipewave', opened(row('Codex', 'tab_open')));
  tabOpenTimes.gemini = say(G.term, AG.gemini, 23.5, 'tab_open  http://skyroute.localhost/skyroute', opened(row('Gemini CLI', 'tab_open')));
  const snap = lines(row('Claude Code', 'snapshot'));
  T.cSnap = say(C.term, AG.claude, 24.7, 'snapshot  interactive:true', [...snap.slice(2, 5), '…']);
  T.xNote = say(X.term, AG.codex, 25.0, 'fill  #note  "Demo went well. Send the proposal…"', lines(row('Codex', 'fill', 0)));
  T.gFrom = say(G.term, AG.gemini, 25.35, 'fill  #from  "Lisbon (LIS)"', lines(row('Gemini CLI', 'fill', 0)));
  T.cClick1 = say(C.term, AG.claude, 26.6, 'click  text=Mark paid', lines(row('Claude Code', 'click', 0)));
  T.xStage = say(X.term, AG.codex, 26.9, 'fill  #stage  "Proposal"', lines(row('Codex', 'fill', 1)));
  T.gTo = say(G.term, AG.gemini, 27.2, 'fill  #to  "Tokyo (NRT)"', lines(row('Gemini CLI', 'fill', 1)));
  T.cClick2 = say(C.term, AG.claude, 28.0, 'click  text=Mark paid', lines(row('Claude Code', 'click', 1)));
  T.xSave = say(X.term, AG.codex, 28.55, 'click  #save', lines(row('Codex', 'click', 0)));
  T.gGo = say(G.term, AG.gemini, 28.9, 'click  #go', lines(row('Gemini CLI', 'click', 0)));
  const ev = lines(row('Claude Code', 'eval'));
  T.cEval = say(C.term, AG.claude, 29.6, 'eval  rows.map(r => ({ invoice, status }))', [ev[0].replace(' (tab-separated)', ''), ...ev.slice(1, 4).map((s) => s.replace('\t', '   '))]);
  // S5: ownership
  T.xTake = say(X.term, AG.codex, 33.4, 'tab_take  "Ledgerly"', [lines(row('Codex', 'tab_take'))[0]], { cls: 'err', lag: 1.25 });
  // S6: hand-off
  T.gHand = say(G.term, AG.gemini, 39.9, 'handoff  ask: Please tick "I\'m not a robot" so I can read the live fares.', [], { maxType: 1.0 });
  G.term.entries.push({ t: T.gHand + 0.1, cmd: '  … waiting for you', sys: true, cls: 'out' });
  const hd = lines(row('Gemini CLI', 'handoff'));
  G.term.entries.push({ t: 44.0, cmd: hd[0], sys: true, cls: 'ok' }); cue(44.0, 'out');
  // S7: crash and cleanup
  G.term.entries.push({ t: 47.2, cmd: '✕ agent process killed', sys: true, cls: 'err' });
  const ch = lines(row('Claude Code', 'tabs_all', 0)).filter((l) => /closed/.test(l)).map((l) => l.replace(/\s+http\S+$/, '').replace(/\s{2,}/g, '  ').trim());
  T.cTabs = say(C.term, AG.claude, 48.4, 'tabs_all  changes:true', ['Changes since your last look:', ...ch]);
  T.cRel = say(C.term, AG.claude, 49.9, 'release', lines(row('Claude Code', 'release')), { cls: 'ok' });
  T.xRel = say(X.term, AG.codex, 50.15, 'release', lines(row('Codex', 'release')), { cls: 'ok' });

  // Browser contents follow the terminals
  for (const [key, cl] of Object.entries(cols)) cl.openAt = tabOpenTimes[key];
  addShots(C.card, [[tabOpenTimes.claude, 'ledgerly-0'], [T.cClick1, 'ledgerly-1'], [T.cClick2, 'ledgerly-2']]);
  addShots(X.card, [[tabOpenTimes.codex, 'pipewave-0'], [T.xStage, 'pipewave-1'], [T.xSave, 'pipewave-2']]);
  addShots(G.card, [[tabOpenTimes.gemini, 'skyroute-0'], [T.gTo, 'skyroute-1'], [T.gGo, 'skyroute-2'], [T.gHand + 0.7, 'handoff'], [43.75, 'skyroute-3']]);
  for (const [key, cl] of Object.entries(cols)) for (const s of cl.card.imgs) cue(s.t, 'shot');
  ripple(C.card, T.cClick1 - 0.1, 1205, 288, AG.claude.color); ripple(C.card, T.cClick2 - 0.1, 1224, 347, AG.claude.color);
  ripple(X.card, T.xSave - 0.1, 1225, 372, AG.codex.color); ripple(G.card, T.gGo - 0.1, 1312, 212, AG.gemini.color);
  focusBox(C.card, T.cSnap - 0.1, T.cSnap + 0.9, 1170, 262, 1230 - 1170 + 50, 280, AG.claude.color);
  focusBox(X.card, T.xNote - 0.6, T.xNote + 0.4, 1074, 251, 304, 84, AG.codex.color);
  focusBox(X.card, T.xStage - 0.5, T.xStage + 0.4, 1074, 180, 304, 39, AG.codex.color);
  focusBox(G.card, T.gFrom - 0.5, T.gFrom + 0.4, 58, 190, 389, 45, AG.gemini.color);
  focusBox(G.card, T.gTo - 0.5, T.gTo + 0.4, 459, 190, 390, 45, AG.gemini.color);

  // S5 shield + reach arc
  const shield = el('div', '', C.c); shield.style.cssText = 'position:absolute;left:-10px;top:-10px;width:580px;height:401px;pointer-events:none;';
  shield.innerHTML = `<svg width="580" height="401" style="overflow:visible"><rect x="4" y="4" width="572" height="393" rx="18" fill="${AG.claude.color}10" stroke="${AG.claude.color}" stroke-width="4" style="filter:drop-shadow(0 0 14px ${AG.claude.color})"/></svg>`;
  const rings = [0, 1, 2].map(() => { const r = el('div', '', C.c); r.style.cssText = `position:absolute;left:0;top:0;width:560px;height:381px;border-radius:14px;border:3px solid ${AG.claude.color};opacity:0;`; return r; });
  const lock = el('div', '', C.c, `<svg width="54" height="62" viewBox="0 0 54 62"><rect x="4" y="26" width="46" height="34" rx="8" fill="${AG.claude.color}"/><path d="M14 26 V18 a13 13 0 0 1 26 0 V26" fill="none" stroke="${AG.claude.color}" stroke-width="7"/><circle cx="27" cy="42" r="5" fill="#0b0e16"/></svg><div style="font:700 17px Segoe UI;letter-spacing:.14em;color:#fff;margin-top:10px">HELD BY</div><div class="mono" style="font-size:19px;color:${AG.claude.color}">reconcile-invoices</div>`);
  lock.style.cssText = 'position:absolute;left:120px;top:80px;width:320px;height:210px;display:flex;flex-direction:column;align-items:center;justify-content:center;border-radius:20px;background:rgba(8,10,18,.88);border:1px solid rgba(255,255,255,.12);';
  const arcSvg = el('div', '', world, `<svg width="1920" height="1080" style="position:absolute;left:0;top:0;overflow:visible"><path id="arc" d="M 860 236 C 840 150, 700 150, 610 214" fill="none" stroke="${AG.codex.color}" stroke-width="5" stroke-linecap="round" pathLength="1" stroke-dasharray="1 1" style="filter:drop-shadow(0 0 10px ${AG.codex.color})"/><circle id="arcHead" r="9" fill="#fff" style="filter:drop-shadow(0 0 12px ${AG.codex.color})"/></svg>`);
  arcSvg.style.cssText = 'position:absolute;left:0;top:0;';
  const arcPath = arcSvg.querySelector('#arc'), arcHead = arcSvg.querySelector('#arcHead');
  const IMPACT = 34.95; cue(IMPACT, 'shield'); cue(34.25, 'zap');

  // S6 toast + human cursor
  const toast = el('div', 'toast', screen, `<div class="app"><svg width="16" height="16" viewBox="0 0 300 130"><path d="M40 112 L78 40 Q84 28 98 28 L202 28 Q216 28 222 40 L260 112 M10 112 L290 112" fill="none" stroke="${AMBER}" stroke-width="22"/></svg>Tabharbor · now</div><div class="t">Task "find-flights" needs you</div><div class="b">Please tick "I'm not a robot" so I can read the live fares.</div>`);
  cue(41.3, 'chime');
  const human = el('div', 'cursor', G.c, cursorSvg('#ffffff')); const hp = el('div', 'pill', human, 'You'); hp.style.background = '#fff';
  const humanRip = el('div', '', G.c); cue(43.45, 'click');

  // S7 particles
  const wfx = $('#wfx').getContext('2d');
  const shards = (() => { const r = rng(42); return Array.from({ length: 900 }, () => { const x = r() * 560, y = r() * 381; return { x: 1300 + x, y: 232 + y, vx: (r() - 0.35) * 220, vy: -60 - r() * 260, s: 2 + r() * 7, d: (x / 560) * 0.5 + r() * 0.35, c: r() < 0.55 ? AG.gemini.color : r() < 0.5 ? '#ffffff' : '#ffd0dc', rot: r() * 6 }; }); })();
  cue(47.2, 'crash'); cue(47.55, 'dissolve');
  G.ghost.innerHTML = '<svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 6l12 12M18 6L6 18"/></svg><b>tab closed automatically</b><span style="font-size:15px;color:#8a93ab">its agent is gone, so its lease was reclaimed</span>';
  C.ghost.innerHTML = `<b>released</b><span style="font-size:15px;color:#8a93ab">all tabs of this lease are closed</span>`; X.ghost.innerHTML = C.ghost.innerHTML;

  // captions
  const caps = [
    [20.9, 25.1, '01 · LEASES', 'Every task gets a lease.'],
    [25.1, 28.7, '01 · LEASES', 'A lease owns only its own tabs.'],
    [28.7, 32.6, '01 · LEASES', 'All at once, in your signed-in Chrome.'],
    [32.6, 39.0, '02 · OWNERSHIP', 'Hands off. Enforced, not requested.'],
    [39.0, 43.9, '03 · HAND-OFF', 'Only a human can do this step? It asks.'],
    [43.9, 46.7, '03 · HAND-OFF', 'Then carries on where you left off.'],
    [46.7, 51.6, '04 · CLEANUP', 'Agent crashed? Its tabs go with it.'],
    [52.0, 57.7, '05 · BUILT TO LAST', 'Small, strict, and accountable.'],
  ].map(([a, b, kick, title]) => { const c = el('div', 'cap', screen); const k = kinetic(c, kick, { x: 0, y: 0, size: 17, weight: 600, spacing: 0.34, color: AMBER, align: 'left' }); const ti = kinetic(c, title, { x: 0, y: 30, size: 54, weight: 600, wdth: 85, align: 'left' }); return { a, b, c, k, ti, kick }; });

  // S8 tiles
  const tileData = [['0', 'dependencies. Plain Node, no build'], ['46', 'tools over MCP and the CLI'], ['1', '"Allow" prompt per Chrome run'], ['8', 'agents at once, proven in tests'], ['100%', 'of actions in the audit log'], ['0', 'orphan tabs after a crash']];
  const tiles = tileData.map(([big, lbl], i) => { const t = el('div', 'tile', screen, `<div class="big">${big}</div><div class="lbl">${lbl}</div>`); const x = 230 + (i % 3) * 500, y = 250 + Math.floor(i / 3) * 260; t.style.left = x + 'px'; t.style.top = y + 'px'; const at = 52.6 + i * 0.42; cue(at, 'slam'); return { t, at }; });
  const ticker = kinetic(screen, [['Works with  ', '#8a93ab'], ['Claude Code · Codex · Gemini CLI · OpenCode · Antigravity', '#e9edf7'], ['  · any MCP client', '#8a93ab']], { x: 960, y: 820, size: 26, weight: 400, spacing: 0.03 });
  cue(55.4, 'whoosh');

  // other cues
  cue(14.6, 'cut'); cue(15.25, 'hit'); cue(16.0, 'rise'); cue(20.4, 'whoosh'); cue(51.6, 'whoosh'); cue(58.0, 'end');
  cue(0, 'scene', 1); cue(7, 'scene', 2); cue(15, 'scene', 3); cue(21, 'scene', 4); cue(32.5, 'scene', 5); cue(39, 'scene', 6); cue(46.5, 'scene', 7); cue(52, 'scene', 8); cue(58, 'scene', 9);
  CUES.sort((a, b) => a.t - b.t);

  F = { s1a, s1b, chaosWrap, chaos, chaosImgs, swaps, crowd, starts, homes, chips, s2a, s2b, s2c, logo, mark, lampDot, word, tag, urlLine, urlRule, facts, cols, shield, rings, lock, arcPath, arcHead, IMPACT, toast, human, humanRip, wfx, shards, caps, tiles, ticker, T };
  await Promise.all([...document.images].map((i) => i.decode().catch(() => {})));
  await document.fonts.ready;
})();

// ---------------------------------------------------------------------------------------------------------------
function render(t, frame = Math.round(t * 60)) {
  if (!F) return;
  const { cols } = F;

  // ===== background parameters per scene
  const p = { base0: '#0b1222', base1: '#020309', fog: 1, dust: 1, beams: [], lamp: null, wash: null };
  // S1 beam from off-screen
  const b1 = env(t, 0.3, 7.0, 1.8, 0.8);
  if (b1 > 0) p.beams.push({ x: -380, y: 180, a: kf(t, [[0, -0.05], [7, 0.42, E.lin]]), w: 0.075, i: b1 * 1.05 });
  // S2 red danger wash
  const danger = env(t, 8.8, 14.6, 2.5, 0.01);
  if (danger > 0) p.wash = { x: 960, y: 540, r: 1100, c: `rgba(255,30,60,${(0.12 + 0.12 * Math.sin(t * 9)) * danger})`, a: 1 };
  // S3 + S9 lighthouse
  const lampOn = Math.max(env(t, 15.25, 20.9, 0.08, 0.9), env(t, 58.0, 63.6, 0.6, 1.2));
  if (lampOn > 0) {
    const spin = t < 30 ? kf(t, [[15.25, 3.6], [17, 5.4, E.outExpo], [21, 6.4, E.lin]]) : kf(t, [[58, 2.2], [64, 3.9, E.lin]]);
    const pulse = t < 30 ? 1 + 1.6 * Math.exp(-(t - 15.25) * 5) * (t > 15.25) : 1;
    p.lamp = { x: 960, y: 372, i: lampOn * Math.min(1.6, pulse) };
    p.beams.push({ x: 960, y: 372, a: spin, w: 0.11, i: lampOn * 0.9, len: 2600 });
    p.beams.push({ x: 960, y: 372, a: spin + Math.PI, w: 0.11, i: lampOn * 0.9, len: 2600 });
  }
  // S4–S7 ambient beams far behind
  const amb = env(t, 20.5, 52.2, 1.5, 0.8);
  if (amb > 0) { p.beams.push({ x: 960, y: -260, a: Math.PI / 2 + Math.sin(t * 0.22) * 0.5, w: 0.16, i: amb * 0.28 }); p.base0 = '#0d1528'; }
  const s8 = env(t, 51.8, 58.2, 0.6, 0.6);
  if (s8 > 0) p.wash = { x: 960, y: 520, r: 1000, c: 'rgba(255,170,60,.10)', a: s8 };
  p.fog = 0.9 + 0.4 * lampOn;
  drawBackground(t, p);

  // ===== letterbox
  const bar = t < 30 ? kf(t, [[0, 138], [20.3, 138], [21.2, 0, E.inOutExpo]]) : kf(t, [[57.6, 0], [58.6, 138, E.inOutExpo]]);
  S($('#barTop'), { height: bar.toFixed(1) + 'px' }); S($('#barBot'), { height: bar.toFixed(1) + 'px' });

  // ===== S1
  F.s1a.render(t, 1.0, 3.5, { stagger: 0.028, dur: 0.9 });
  F.s1b.render(t, 4.0, 6.5, { stagger: 0.035, dur: 0.9 });

  // ===== S2 chaos
  const inChaos = t > 6.9 && t < 14.62;
  S(F.chaosWrap, { display: inChaos ? 'block' : 'none' });
  const shake = (amp, seed) => [wob(t * 9, seed) * amp, wob(t * 11, seed + 3) * amp];
  if (inChaos) {
    const kIn = E.outExpo(lin(t, 7.0, 8.2));
    const amp = kf(t, [[10.5, 0], [14.6, 16, E.in3]]);
    const [sx, sy] = shake(amp, 1);
    let si = -1; for (let i = 0; i < F.swaps.length; i++) if (t >= F.swaps[i]) si = i;
    const since = si >= 0 ? t - F.swaps[si] : 9;
    const glitch = since < 0.07 ? 1 : 0;
    const gx = glitch ? (hash(si + 1) - 0.5) * 40 : 0;
    S(F.chaosWrap, { transform: `translate(-50%,-50%) translate(${sx + gx}px,${sy}px) scale(${(mix(1.25, 1.6, kIn)).toFixed(4)}) rotateX(${((1 - kIn) * 18).toFixed(2)}deg)`, opacity: kIn.toFixed(3),
      filter: (glitch ? `drop-shadow(8px 0 0 rgba(255,0,70,.75)) drop-shadow(-8px 0 0 rgba(0,230,255,.7)) ` : '') + `brightness(${(1 - 0.55 * E.out3(lin(t, 11.7, 12.2))).toFixed(3)})` });
    const cur = si < 0 ? 0 : (si % F.chaosImgs.length);
    F.chaosImgs.forEach((im, i) => S(im, { opacity: t < 7.6 ? (i === 0 ? 1 : 0) : (i === cur ? 1 : 0), transform: glitch && i === cur ? `translateX(${(hash(si * 3) - 0.5) * 30}px)` : 'none' }));
    const curSite = ['ledgerly', 'pipewave', 'skyroute'][(chaosShotsSite(cur))];
    const s = SITES[curSite];
    const urlHtml = `<b>${s.host}</b>${s.path}`;
    if (F.chaos.box._u !== urlHtml) { F.chaos.box.innerHTML = urlHtml; F.chaos.box._u = urlHtml; }
    F.chaos.tabEls.forEach((te) => { te.ttl.textContent = SITES[te.site].title; te.tb.classList.toggle('on', te.site === curSite); });
  }
  F.crowd.forEach((c, i) => {
    if (!inChaos || t < 7.7) { S(c.e, { display: 'none' }); return; }
    const k = E.outExpo(lin(t, 7.8 + i * 0.18, 9.0 + i * 0.18));
    const j = kf(t, [[9, 30], [14.6, 140, E.in3]]);
    const tx = F.homes[i][0] + wob(t * 1.3, i * 7) * j, ty = F.homes[i][1] + wob(t * 1.1, i * 5 + 2) * j * 0.7;
    const x = mix(F.starts[i][0], tx, k), y = mix(F.starts[i][1], ty, k);
    S(c.e, { display: 'block', transform: `translate(${x.toFixed(1)}px,${y.toFixed(1)}px)` });
  });
  F.chips.forEach((c) => {
    if (!inChaos || t < c.t) { S(c.c, { display: 'none' }); return; }
    const k = E.outBack(lin(t, c.t, c.t + 0.35)); const [sx, sy] = shake(kf(t, [[11, 2], [14.6, 10]]), c.x);
    S(c.c, { display: 'block', transform: `translate(${c.x + sx}px,${c.y + sy}px) scale(${k.toFixed(3)})`, opacity: clamp(k).toFixed(3) });
  });
  if (inChaos) { F.s2a.render(t, 8.1, 11.3, { dur: 0.6 }); F.s2b.render(t, 9.0, 11.3, { dur: 0.6 }); } else { F.s2a.render(t, 99, 99); F.s2b.render(t, 99, 99); }
  F.s2c.render(t, 11.8, inChaos ? 99 : 0, { stagger: 0.03, dur: 0.35, blur: 20, rise: 0, fromCenter: true });
  if (inChaos && t > 11.8) { const g = Math.floor(t * 30) % 5 === 0; S(F.s2c.box, { transform: `translateX(-50%) translate(${g ? (hash(frame) - 0.5) * 30 : 0}px,0)`, textShadow: g ? '6px 0 rgba(0,230,255,.8), -6px 0 rgba(255,0,80,.9)' : '0 0 60px rgba(255,40,70,.6)' }); }
  if (!inChaos) S(F.s2c.box, { display: 'none' });

  // ===== S3 / S9 logo
  const logoOn = (t > 15.1 && t < 21.3) || t > 57.9;
  S(F.logo, { display: logoOn ? 'block' : 'none' });
  if (logoOn) {
    const late = t > 50;
    const tb = late ? 58.0 : 15.25;
    const exit = late ? 0 : E.inOutExpo(lin(t, 19.95, 20.65));
    const fadeAll = late ? 1 - lin(t, 63.0, 64.0) : 1;
    S(F.logo, { transform: `translateY(${(-exit * 160).toFixed(1)}px) scale(${(1 - exit * 0.15).toFixed(4)})`, opacity: ((1 - exit) * fadeAll).toFixed(3), transformOrigin: '960px 500px', filter: exit > 0.01 ? `blur(${(exit * 14).toFixed(1)}px)` : 'none' });
    const dk = (a, b) => (1 - E.inOut(lin(t, tb + a, tb + b))).toFixed(4);
    F.mark.querySelector('#hull').style.strokeDashoffset = dk(0.35, 1.35);
    F.mark.querySelector('#base').style.strokeDashoffset = dk(0.2, 1.0);
    F.mark.querySelector('#win').style.strokeDashoffset = dk(0.8, 1.5);
    S(F.lampDot, { opacity: clamp((t - tb) * 12).toFixed(3), transform: `scale(${(1 + 0.15 * Math.sin(t * 3)).toFixed(3)})` });
    F.word.render(t, tb + 0.7, 99, { stagger: 0.06, dur: 1.0, blur: 18, rise: 0, fromCenter: true, track: [0.62, 0.3], trackDur: 2.4 });
    F.tag.render(t, tb + 2.2, 99, { stagger: 0.012, dur: 0.8 });
    if (late) { F.urlLine.render(t, tb + 1.6, 99, { stagger: 0.015, dur: 0.6, blur: 6 }); F.facts.render(t, tb + 2.6, 99, { stagger: 0.008, dur: 0.6 }); }
    else { F.urlLine.render(t, 99, 99); F.facts.render(t, 99, 99); }
    S(F.urlRule, { opacity: late ? E.out3(lin(t, tb + 2.0, tb + 3.0)).toFixed(3) : '0', transform: `scaleX(${late ? E.outExpo(lin(t, tb + 2.0, tb + 3.2)).toFixed(4) : 0})` });
  }

  // ===== world camera (S4–S7)
  const worldOn = t > 20.3 && t < 52.4;
  S($('#persp'), { display: worldOn ? 'block' : 'none' });
  if (worldOn) {
    // [focusX, focusY, scale, rotX, rotY]
    const cam = kf(t, [[20.3, [960, 560, 0.92, 14, 0]], [24, [960, 600, 0.98, 6, 0], E.out3], [32.3, [960, 610, 1.0, 2, 0], E.lin],
      [33.4, [650, 470, 1.34, 0, 6], E.inOutExpo], [38.6, [690, 480, 1.38, 0, 4], E.lin],
      [40.0, [1580, 425, 1.78, 0, -5], E.inOutExpo], [45.7, [1560, 430, 1.82, 0, -3], E.lin],
      [46.9, [960, 610, 1.0, 3, 0], E.inOutExpo], [51.5, [960, 620, 0.97, 4, 0], E.lin], [52.4, [960, 640, 0.7, 20, 0], E.inExpo]]);
    let [fx, fy, sc, rx, ry] = cam;
    let [shx, shy] = [0, 0];
    const hitK = Math.exp(-Math.max(0, t - F.IMPACT) * 9) * (t > F.IMPACT ? 1 : 0); shx += wob(t * 40, 2) * 10 * hitK; shy += wob(t * 37, 5) * 6 * hitK;
    const crashK = Math.exp(-Math.max(0, t - 47.2) * 6) * (t > 47.2 ? 1 : 0); shx += wob(t * 45, 9) * 14 * crashK; shy += wob(t * 41, 1) * 8 * crashK;
    const op = Math.min(E.out3(lin(t, 20.6, 21.4)), 1 - E.in3(lin(t, 51.7, 52.35)));
    S(world, { transform: `translate3d(${((960 - fx) * sc + shx).toFixed(2)}px,${((540 - fy) * sc + shy).toFixed(2)}px,0) scale(${sc.toFixed(4)}) rotateX(${rx.toFixed(3)}deg) rotateY(${ry.toFixed(3)}deg)`, opacity: op.toFixed(3) });
    for (const [key, cl] of Object.entries(cols)) {
      const i = cl.a.col;
      const kIn = E.outExpo(lin(t, 20.65 + i * 0.14, 21.95 + i * 0.14));
      const fan = [9, 0, -9][i];
      S(cl.c, { transform: `translate3d(0,${((1 - kIn) * 220).toFixed(1)}px,${((1 - kIn) * -300).toFixed(1)}px) rotateY(${fan}deg)`, opacity: kIn.toFixed(3) });
      // browser chrome state
      const open = t >= cl.openAt;
      const s = SITES[{ claude: 'ledgerly', codex: 'pipewave', gemini: 'skyroute' }[key]];
      const urlHtml = open ? `<b>${s.host}</b>${s.path}` : 'about:blank';
      if (cl.card.box._u !== urlHtml) { cl.card.box.innerHTML = urlHtml; cl.card.box._u = urlHtml; }
      cl.card.tabEls.forEach((te) => { const otherOpen = t >= cols[{ ledgerly: 'claude', pipewave: 'codex', skyroute: 'gemini' }[te.site]].openAt; const title = otherOpen ? SITES[te.site].title : 'New Tab'; if (te.ttl.textContent !== title) te.ttl.textContent = title; });
      renderShots(cl.card, t); renderRipples(cl.card, t);
      for (const f of cl.card.fx) if (f.kind === 'focus') S(f.box, { opacity: env(t, f.t0, f.t1, 0.15, 0.25).toFixed(3) });
      renderTerm(cl.term, t);
      // status pill
      let st = 'IDLE', sc2 = '#5c6480';
      const busy = cl.term.entries.some((e) => !e.sys && t >= e.t && t < e.tOut + 0.6);
      if (busy) { st = 'WORKING'; sc2 = cl.a.color; }
      if (key === 'codex' && t >= F.T.xTake && t < 38.8) { st = 'REFUSED'; sc2 = '#ff5a6e'; }
      if (key === 'gemini' && t >= F.T.gHand && t < 44.0) { st = 'WAITING ON YOU'; sc2 = AMBER; }
      if (key === 'gemini' && t >= 47.2) { st = 'CRASHED'; sc2 = '#ff5a6e'; }
      if ((key === 'claude' && t >= F.T.cRel) || (key === 'codex' && t >= F.T.xRel)) { st = 'RELEASED'; sc2 = '#62e39b'; }
      if (cl.term.state.textContent !== st) cl.term.state.textContent = st;
      S(cl.term.state, { color: sc2, background: sc2 + '22', border: `1px solid ${sc2}66` });
      // tether pulse while working
      S(cl.tether, { opacity: (busy ? 0.75 + 0.25 * Math.sin(t * 20) : 0.45).toFixed(3) });
    }
    // S5 shield
    const shOn = env(t, F.IMPACT - 0.05, 38.6, 0.12, 0.6);
    S(F.shield, { opacity: shOn.toFixed(3), transform: `scale(${(1 + 0.03 * Math.exp(-Math.max(0, t - F.IMPACT) * 6)).toFixed(4)})` });
    F.rings.forEach((r, i) => { const k = lin(t, F.IMPACT + i * 0.14, F.IMPACT + i * 0.14 + 0.9); S(r, { opacity: (t > F.IMPACT ? (1 - k) * 0.9 : 0).toFixed(3), transform: `scale(${(1 + E.out3(k) * 0.22).toFixed(4)})` }); });
    S(F.lock, { opacity: env(t, F.IMPACT + 0.05, 38.4, 0.25, 0.5).toFixed(3), transform: `scale(${(0.6 + 0.4 * E.outBack(lin(t, F.IMPACT + 0.05, F.IMPACT + 0.45))).toFixed(4)})` });
    const draw = E.inOut(lin(t, 34.15, F.IMPACT)), retract = E.inOut(lin(t, 35.3, 35.9));
    F.arcPath.style.strokeDashoffset = (1 - draw + retract).toFixed(4);
    F.arcPath.style.stroke = t > F.IMPACT ? '#ff5a6e' : AG.codex.color;
    F.arcPath.style.opacity = t < 34.15 || t > 35.9 ? 0 : 1;
    if (t > 34.15 && t < F.IMPACT + 0.05) { const L = F.arcPath.getTotalLength(), pt = F.arcPath.getPointAtLength(L * draw); F.arcHead.setAttribute('cx', pt.x); F.arcHead.setAttribute('cy', pt.y); F.arcHead.style.opacity = 1; } else F.arcHead.style.opacity = 0;
    // S6 human cursor (in Gemini's column, card coordinates)
    const hk = E.inOut(lin(t, 41.9, 43.25));
    const hx = mix(520, 578 * K - 6, hk), hy = mix(360, 64 + 433 * K - 6, hk);
    S(F.human, { display: t > 41.7 && t < 44.7 ? 'block' : 'none', transform: `translate(${hx.toFixed(1)}px,${hy.toFixed(1)}px) scale(${t > 43.4 && t < 43.55 ? 0.85 : 1})`, opacity: env(t, 41.7, 44.7, 0.3, 0.4).toFixed(3) });
    const rk = lin(t, 43.45, 44.1);
    S(F.humanRip, { display: t > 43.45 && rk < 1 ? 'block' : 'none', position: 'absolute', left: (578 * K - 6 - 40 * E.out3(rk) + 6).toFixed(1) + 'px', top: (64 + 433 * K - 6 - 40 * E.out3(rk) + 6).toFixed(1) + 'px', width: (80 * E.out3(rk)).toFixed(1) + 'px', height: (80 * E.out3(rk)).toFixed(1) + 'px', borderRadius: '50%', border: '3px solid #fff', opacity: (1 - rk).toFixed(3) });
    // S7 crash, dissolve, release
    const G = cols.gemini;
    const red = t > 47.2 ? Math.exp(-(t - 47.2) * 4) : 0;
    S(G.term.tm, { boxShadow: `0 30px 80px rgba(0,0,0,.55), 0 0 0 ${red > 0.02 ? 2 : 1}px ${red > 0.02 ? `rgba(255,80,100,${red.toFixed(3)})` : 'rgba(255,255,255,.07)'}, 0 0 ${(80 * red).toFixed(0)}px rgba(255,60,90,${(0.8 * red).toFixed(3)})`,
      filter: t > 47.6 ? `grayscale(${lin(t, 47.6, 48.4).toFixed(3)}) brightness(${(1 - 0.45 * lin(t, 47.6, 48.4)).toFixed(3)})` : 'none',
      transform: red > 0.05 ? `translate(${(wob(t * 60, 4) * 10 * red).toFixed(1)}px,0)` : 'none' });
    const dk = lin(t, 47.5, 48.2);
    S(G.card.b, { opacity: (1 - E.in3(dk)).toFixed(3), filter: dk > 0 ? `blur(${(dk * 8).toFixed(1)}px) saturate(${(1 - dk).toFixed(2)})` : 'none', transform: `scale(${(1 - 0.04 * dk).toFixed(4)})` });
    if (t > 47.5) S(G.tether, { opacity: (0.45 * (1 - dk)).toFixed(3) });
    S(G.badge, { opacity: (1 - 0.7 * dk).toFixed(3), textDecoration: t > 48 ? 'line-through' : 'none' });
    S(G.ghost, { opacity: env(t, 48.3, 99, 0.5, 0.1).toFixed(3) });
    for (const [key, T0] of [['claude', F.T.cRel], ['codex', F.T.xRel]]) {
      const cl = cols[key], k = lin(t, T0 + 0.2, T0 + 0.8);
      S(cl.card.b, { opacity: (1 - E.in3(k)).toFixed(3), transform: `scale(${(1 - 0.05 * k).toFixed(4)})`, filter: k > 0 ? `blur(${(k * 6).toFixed(1)}px)` : 'none' });
      S(cl.ghost, { opacity: env(t, T0 + 0.6, 99, 0.4, 0.1).toFixed(3) });
      S(cl.badge, { opacity: (1 - 0.6 * k).toFixed(3) });
    }
    // particles
    const w = F.wfx; w.clearRect(0, 0, W, H);
    if (t > 47.45 && t < 50.5) {
      for (const s of F.shards) {
        const dt = t - 47.45 - s.d * 0.6; if (dt <= 0) continue;
        const a = clamp(1 - dt / 1.7); if (a <= 0) continue;
        const x = s.x + s.vx * dt + 40 * dt * dt, y = s.y + s.vy * dt - 30 * dt * dt;
        w.globalAlpha = a; w.fillStyle = s.c; w.save(); w.translate(x, y); w.rotate(s.rot + dt * 3); w.fillRect(-s.s / 2, -s.s / 2, s.s, s.s * 0.6); w.restore();
      }
      w.globalAlpha = 1;
    }
  }

  // ===== captions
  for (const c of F.caps) {
    if (t < c.a - 0.1 || t > c.b + 0.8) { S(c.c, { display: 'none' }); continue; }
    S(c.c, { display: 'block' });
    const prev = F.caps.find((o) => o.b === c.a && o.kick === c.kick);
    const next = F.caps.find((o) => o.a === c.b && o.kick === c.kick);
    c.k.render(t, prev ? -1 : c.a, next ? 99 : c.b - 0.45, { stagger: 0.02, dur: 0.5, blur: 6, rise: 10 });
    c.ti.render(t, c.a + 0.08, c.b - 0.45, { stagger: 0.018, dur: 0.6 });
  }

  // ===== S6 toast
  const tk = env(t, 41.3, 44.6, 0.5, 0.4, E.outExpo);
  S(F.toast, { display: tk > 0.001 ? 'block' : 'none', transform: `translateX(${((1 - tk) * 460).toFixed(1)}px)`, opacity: clamp(tk * 1.5).toFixed(3) });

  // ===== S8 tiles
  for (const tl of F.tiles) {
    if (t < tl.at || t > 58.3) { S(tl.t, { display: 'none' }); continue; }
    const k = lin(t, tl.at, tl.at + 0.32), ko = E.in3(lin(t, 57.5, 58.1));
    S(tl.t, { display: 'block', opacity: (clamp(k * 2) * (1 - ko)).toFixed(3), transform: `scale(${(mix(1.5, 1, E.outExpo(k)) + ko * 0.4).toFixed(4)})`, filter: `blur(${((1 - E.outExpo(k)) * 12 + ko * 14).toFixed(1)}px)`,
      boxShadow: `0 0 ${(60 * Math.exp(-(t - tl.at) * 5)).toFixed(0)}px rgba(255,190,85,${(0.5 * Math.exp(-(t - tl.at) * 4)).toFixed(3)})` });
  }
  F.ticker.render(t, 55.4, 57.5, { stagger: 0.01, dur: 0.6 });

  // ===== flash + grain
  let fl = 0, flc = '#fff';
  fl = Math.max(fl, 0.85 * Math.exp(-Math.max(0, t - 15.25) * 7) * (t > 15.25 && t < 17 ? 1 : 0));
  fl = Math.max(fl, 0.35 * Math.exp(-Math.max(0, t - F.IMPACT) * 10) * (t > F.IMPACT && t < 36 ? 1 : 0));
  for (const tl of F.tiles) if (t > tl.at && t < tl.at + 0.5) fl = Math.max(fl, 0.18 * Math.exp(-(t - tl.at) * 12));
  if (t > 47.2 && t < 48) { fl = Math.max(fl, 0.4 * Math.exp(-(t - 47.2) * 8)); flc = '#ff3355'; }
  if (t >= 14.6 && t < 15.25) { fl = 1; flc = '#000'; }
  S($('#flash'), { opacity: fl.toFixed(3), background: flc });
  drawGrain(frame);
}
function chaosShotsSite(i) { return [0, 1, 2, 0, 1, 2, 2, 1, 0][i]; }
window.render = render;

// live preview: open index.html#play in a browser to watch in real time (#t=33 to start at a time)
if (location.hash.startsWith('#play') || location.hash.startsWith('#t=')) {
  window.ready.then(() => {
    const start = parseFloat((location.hash.match(/t=([\d.]+)/) || [])[1] || 0), t0 = performance.now();
    const loop = () => { const t = start + (performance.now() - t0) / 1000; render(t % DURATION); requestAnimationFrame(loop); };
    loop();
  });
}
