// Builds the trailer: renders the film in parallel segments, concatenates them, synthesises the soundtrack from the
// film's cue list, and muxes. Then cuts the README teaser GIF and the still images.
//
//   node promo/build.mjs [out-dir, default promo/out] [--workers 3] [--only video|audio|mux|gif|web|stills]
// The README uses tabharbor-trailer-web.mp4 (as docs/media/tabharbor-trailer.mp4), the teaser GIF and the .jpg stills.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : path.join(HERE, 'out')); // promo/out is gitignored
const argv = process.argv.slice(process.argv[2] && !process.argv[2].startsWith('--') ? 3 : 2);
const opt = (n, d) => { const i = argv.indexOf('--' + n); return i < 0 ? d : argv[i + 1]; };
const only = opt('only');
const workers = +opt('workers', 3);
const DURATION = 64, FPS = 60;
fs.mkdirSync(OUT, { recursive: true });
const run = (cmd, args) => new Promise((res, rej) => spawn(cmd, args, { stdio: 'inherit' }).on('exit', (c) => (c ? rej(new Error(`${cmd} exited ${c}`)) : res())));
const render = (...a) => run(process.execPath, [path.join(HERE, 'render.mjs'), ...a]);
const step = (name) => !only || only === name;

if (step('video')) {
  const seg = Math.ceil(DURATION / workers);
  await Promise.all(Array.from({ length: workers }, (_, i) => render('--out', path.join(OUT, `seg${i}.mp4`), '--from', String(i * seg), '--to', String(Math.min(DURATION, (i + 1) * seg)), '--fps', String(FPS))));
  fs.writeFileSync(path.join(OUT, 'segs.txt'), Array.from({ length: workers }, (_, i) => `file 'seg${i}.mp4'`).join('\n'));
  await run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(OUT, 'segs.txt'), '-c', 'copy', path.join(OUT, 'video.mp4')]);
}
if (step('audio')) {
  await render('--cues', path.join(OUT, 'cues.json'));
  await run('python', ['-I', path.join(HERE, 'soundtrack.py'), path.join(OUT, 'cues.json'), path.join(OUT, 'soundtrack.wav')]);
}
if (step('mux')) {
  await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', path.join(OUT, 'video.mp4'), '-i', path.join(OUT, 'soundtrack.wav'), '-c:v', 'copy', '-c:a', 'aac', '-b:a', '256k', '-shortest', '-movflags', '+faststart', path.join(OUT, 'tabharbor-trailer.mp4')]);
}
if (step('gif')) {
  // README teaser (GitHub plays GIFs inline, not video): the logo, the three agents at work, the ownership refusal.
  // Rendered straight from the film without grain at GIF size and rate, so frames stay flat and compress well.
  const parts = [[15.2, 19.3], [23.0, 29.9], [33.6, 36.8]];
  const list = [];
  for (const [i, [a, b]] of parts.entries()) {
    const f = path.join(OUT, `teaser${i}.mp4`); list.push(`file 'teaser${i}.mp4'`);
    await render('--out', f, '--from', String(a), '--to', String(b), '--fps', '15', '--width', '880', '--nograin', '--crf', '10', '--preset', 'medium');
  }
  fs.writeFileSync(path.join(OUT, 'teaser.txt'), list.join('\n'));
  await run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(OUT, 'teaser.txt'), '-c', 'copy', path.join(OUT, 'teaser.mp4')]);
  await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', path.join(OUT, 'teaser.mp4'), '-filter_complex',
    'scale=800:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96:stats_mode=full[pal];[b][pal]paletteuse=dither=none:diff_mode=rectangle', '-loop', '0', path.join(OUT, 'tabharbor-teaser.gif')]);
}
if (step('web')) {
  // A copy small enough to commit and to upload into a GitHub README as an inline player (10 MB limit).
  await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', path.join(OUT, 'tabharbor-trailer.mp4'), '-vf', 'hqdn3d=5:4:7:5,scale=1920:-2', '-c:v', 'libx264', '-preset', 'slow',
    '-b:v', opt('kbps', '1050') + 'k', '-maxrate', '2500k', '-bufsize', '5000k', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', path.join(OUT, 'tabharbor-trailer-web.mp4')]);
}
if (step('stills')) {
  await render('--stills', OUT, '--scale', '1', '19.6:still-logo', '30.4:still-leases', '35.6:still-ownership', '42.9:still-handoff', '48.0:still-cleanup', '56.8:still-numbers', '62.0:still-endcard');
  const ff = (...a) => run('ffmpeg', ['-y', '-loglevel', 'error', ...a]);
  await ff('-i', path.join(OUT, 'still-logo.png'), '-vf', 'crop=1920:620:0:225', path.join(OUT, 'tabharbor-banner.png'));
  await ff('-i', path.join(OUT, 'still-endcard.png'), '-vf', 'crop=1280:640:320:252', path.join(OUT, 'social-preview.png')); // GitHub social card, 2:1 (upload the .jpg: the limit is 1 MB)
  for (const n of ['still-leases', 'still-ownership', 'still-handoff', 'still-cleanup', 'still-numbers', 'still-endcard', 'tabharbor-banner', 'social-preview']) await ff('-i', path.join(OUT, n + '.png'), '-q:v', '2', path.join(OUT, n + '.jpg'));
}
console.log('done →', OUT);
