// A file a tool was told to write (download, screenshot, pdf, recording) that the operating system refused. On Windows
// the usual cause is Controlled Folder Access (ransomware protection): it stops programs it does not trust, such as
// node or ffmpeg, from writing to Documents, Pictures, Videos, Desktop and other protected folders, and records each
// block in the Defender event log. That log is read here, only after a write has failed, so the agent is told the
// actual cause and what to do instead of a bare EPERM.
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Err } from './errors.js';

const DENIED = new Set(['EPERM', 'EACCES']);

/** An Err for a refused write, or the error unchanged when it is not one. `file` defaults to the error's own path. */
export function explainWrite(e, file = e?.path) {
  if (!e || e.code === undefined || !DENIED.has(e.code) || !file) return e;
  const block = process.platform === 'win32' ? recentBlock(file) : null;
  if (block) {
    return new Err('write_blocked', `Windows Controlled Folder Access stopped ${path.basename(block.process)} from writing ${file}: ${block.folder} is a protected folder. `
      + `Save it to a folder that is not protected instead, for example ${path.join(os.homedir(), 'Downloads')} or ${os.tmpdir()}. `
      + `To allow it there, the user can add ${block.process} under Windows Security > Virus & threat protection > Ransomware protection > Allowed apps.`);
  }
  return new Err('write_failed', `Could not write ${file}: the system refused it (${e.code}). Choose another folder, one this user can write to.`);
}

/** The Controlled Folder Access block (event 1123) of the last minute that covers `file`, or null. */
function recentBlock(file) {
  const ps = `Get-WinEvent -FilterHashtable @{LogName='Microsoft-Windows-Windows Defender/Operational'; Id=1123; StartTime=(Get-Date).AddSeconds(-60)} -MaxEvents 20 -ErrorAction SilentlyContinue | ForEach-Object { $_.Message -replace "\\r?\\n", " " }`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  const target = path.resolve(file).toLowerCase();
  for (const line of (r.stdout || '').split(/\r?\n/)) {
    const proc = /Process Name:\s*(.+?)\s+(?:Security intelligence|Product version|$)/i.exec(line)?.[1];
    const raw = /\bPath:\s*(.+?)\s+Process Name:/i.exec(line)?.[1];
    if (!proc || !raw) continue;
    const folder = path.resolve(raw.replace(/%userprofile%/i, os.homedir()));
    if (target === folder.toLowerCase() || target.startsWith(folder.toLowerCase() + path.sep)) return { process: proc.trim(), folder };
  }
  return null;
}
