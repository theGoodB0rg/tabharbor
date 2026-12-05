// A desktop notification, so the user notices an agent waiting for them while they work in another window.
// Windows only, with no dependency: Windows PowerShell (5.1, present on every Windows 10/11) reaches the toast API
// through its WinRT bridge. The toast is shown under PowerShell's own app id, which Windows always has registered;
// an unregistered id would be dropped without a word.
import { spawn } from 'node:child_process';

const APP_ID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';
const xml = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]);

/** Show a toast. Resolves to null when it was shown, else the reason it was not (never rejects). */
export function notify(title, body) {
  if (process.platform !== 'win32') return Promise.resolve('desktop notifications are only implemented on Windows');
  const toast = `<toast duration="long"><visual><binding template="ToastGeneric"><text>${xml(title)}</text><text>${xml(body)}</text></binding></visual><audio src="ms-winsoundevent:Notification.Reminder"/></toast>`;
  const ps = `$ErrorActionPreference = 'Stop'
[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
$x = New-Object Windows.Data.Xml.Dom.XmlDocument
$x.LoadXml('${toast.replace(/'/g, "''")}')
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${APP_ID}').Show([Windows.UI.Notifications.ToastNotification]::new($x))`;
  return new Promise((resolve) => {
    let err = '';
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')],
      { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    const timer = setTimeout(() => { p.kill(); resolve('PowerShell did not show it within 15 s'); }, 15000);
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => { clearTimeout(timer); resolve(`PowerShell could not be started (${e.code || e.message})`); });
    p.on('exit', (code) => { clearTimeout(timer); resolve(code === 0 ? null : `PowerShell failed: ${err.trim().split('\n')[0] || `exit code ${code}`}`); });
  });
}
