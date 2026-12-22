// The two helpers nearly every module needs.
export const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/** Call onLine for each complete line arriving on a socket. Every message Tabharbor's processes exchange is one line of
 *  JSON, which never holds a raw newline. */
export function onLines(sock, onLine) {
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (chunk) => {
    buf += chunk;
    for (let i; (i = buf.indexOf('\n')) >= 0;) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) onLine(line); }
  });
}
