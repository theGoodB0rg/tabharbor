// Video of one tab. Chrome's screencast sends a frame each time the page repaints; every frame is written to a temp
// folder with the moment it arrived, and at stop ffmpeg joins them, each shown for as long as it was on screen.
// Bounded in length and frame count. The frames are deleted afterwards, and when the tab or its lease goes away.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Err } from './errors.js';
import { explainWrite } from './writeguard.js';
import { outputPath } from './policy.js';

const MAX_FRAMES = 20000, MAX_SECONDS = 1800;
const EVEN = 'scale=trunc(iw/2)*2:trunc(ih/2)*2';   // most video codecs need even dimensions
const FORMATS = {
  '.mp4': ['-vf', EVEN, '-r', '25', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'],
  '.webm': ['-vf', EVEN, '-r', '25', '-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '35'],
  '.gif': ['-vf', 'fps=10,split[a][b];[a]palettegen[p];[b][p]paletteuse'],
};

export async function record(tab, { action, path: out, maxSeconds = 300 } = {}, cfg = {}) {
  if (action === 'start') {
    if (tab.recorder) throw new Err('bad_args', 'This tab is already recording. Stop or cancel that recording first.');
    const seconds = Math.min(Number(maxSeconds) || 300, MAX_SECONDS);
    await new Recording(tab, seconds).start();
    return `recording this tab (at most ${seconds}s). Act on the page, then call record with action "stop" and an absolute .mp4, .webm or .gif path.`;
  }
  const rec = tab.recorder;
  if (!rec) throw new Err('bad_args', 'This tab is not recording. Start with action "start".');
  if (action === 'cancel') { await rec.stop(); rec.discard(); return 'recording discarded'; }
  if (action !== 'stop') throw new Err('bad_args', 'record action must be start, stop or cancel.');
  // The path is checked before stopping, so a bad one does not cost the recording.
  const file = outputPath(out, 'record path'), ext = path.extname(file).toLowerCase();
  if (!FORMATS[ext]) throw new Err('bad_args', 'record path must end in .mp4, .webm or .gif. The recording is still running.');
  await rec.stop();
  if (!rec.frames.length) { rec.discard(); throw new Err('record_empty', 'No frames were captured: the tab never painted.'); }
  await encode(rec, file, ext, cfg.ffmpegPath || 'ffmpeg');
  rec.discard();
  const secs = ((rec.stoppedAt - rec.startedAt) / 1000).toFixed(1);
  return `saved ${file} (${secs}s, ${rec.frames.length} frames${rec.capped ? `; capture stopped at the ${rec.maxMs / 1000}s limit` : ''})`;
}

class Recording {
  frames = []; startedAt = 0; stoppedAt = 0; capped = false; #timer = null;
  constructor(tab, seconds) { this.tab = tab; this.maxMs = seconds * 1000; }
  get live() { return !this.stoppedAt; }

  async start() {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabharbor-rec-'));
    this.sink = (f) => {
      if (!this.live || this.frames.length >= MAX_FRAMES) return;
      const file = path.join(this.dir, `${String(this.frames.length).padStart(6, '0')}.jpg`);
      try { fs.writeFileSync(file, Buffer.from(f.data, 'base64')); this.frames.push({ file, at: Date.now() }); } catch {}
    };
    this.tab.recorder = this;
    this.tab.frameSinks.add(this.sink);
    this.startedAt = Date.now();
    try { await this.tab.send('Page.startScreencast', { format: 'jpeg', quality: 80, everyNthFrame: 1 }); }
    catch (e) { this.discard(); throw e; }
    this.#timer = setTimeout(() => { this.capped = true; this.stop().catch(() => {}); }, this.maxMs);
    this.#timer.unref();
  }

  async stop() {
    if (!this.live) return;
    this.stoppedAt = Date.now();
    clearTimeout(this.#timer);
    this.tab.frameSinks.delete(this.sink);
    await this.tab.send('Page.stopScreencast').catch(() => {});
  }

  /** Forget the recording and delete its frames. Safe to call more than once, and after the tab is gone. */
  discard(keepFrames = false) {
    this.stoppedAt ||= Date.now();
    clearTimeout(this.#timer);
    this.tab.frameSinks.delete(this.sink);
    if (this.tab.recorder === this) this.tab.recorder = null;
    if (!keepFrames) fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

/** Join the frames with ffmpeg's concat demuxer, which honours a duration per frame. No shell is involved. */
async function encode(rec, file, ext, ffmpeg) {
  const q = (p) => `'${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`;
  const lines = rec.frames.map((f, i) => `file ${q(f.file)}\nduration ${Math.max(0.04, ((rec.frames[i + 1]?.at ?? rec.stoppedAt) - f.at) / 1000).toFixed(3)}`);
  const list = path.join(rec.dir, 'frames.txt');
  // The demuxer ignores the last entry's duration unless the last file is listed once more.
  fs.writeFileSync(list, `ffconcat version 1.0\n${lines.join('\n')}\nfile ${q(rec.frames.at(-1).file)}\n`);
  const args = ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, ...FORMATS[ext], file];
  const err = await new Promise((resolve) => {
    let stderr = '';
    const p = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    const timer = setTimeout(() => { p.kill(); stderr += 'timed out after 10 min'; }, 600000);
    p.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    p.on('error', (e) => { clearTimeout(timer); resolve(e.code === 'ENOENT' ? 'missing' : e.message); });
    p.on('close', (code) => { clearTimeout(timer); resolve(code === 0 ? null : stderr.trim() || `exit code ${code}`); });
  });
  if (!err) return;
  rec.discard(true);   // keep the frames so the work is not lost
  if (err === 'missing') throw new Err('ffmpeg_missing', `ffmpeg was not found. Install it, or set "ffmpegPath" in the config. The ${rec.frames.length} frames are kept in ${rec.dir} (list: frames.txt).`);
  // ffmpeg is a program Controlled Folder Access often does not trust: a refused write is explained, not passed on raw.
  if (/permission denied|operation not permitted/i.test(err)) {
    const why = explainWrite(Object.assign(new Error(err), { code: 'EACCES' }), file);
    throw new Err(why.code, `${why.message} The ${rec.frames.length} frames are kept in ${rec.dir}.`);
  }
  throw new Err('record_failed', `ffmpeg could not make the video: ${err}. The frames are kept in ${rec.dir}.`);
}
