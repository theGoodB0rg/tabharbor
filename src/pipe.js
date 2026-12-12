// The local pipe a singleton process (the daemon, the keeper) listens on. Being the only listener is what makes it a
// singleton, so there are no lock files to go stale.
import fs from 'node:fs';
import net from 'node:net';

/** Listen on `pipe`, or exit the process if another live process already does. */
export function listen(server, pipe) {
  return new Promise((resolve) => {
    const deadline = Date.now() + 10000;
    const attempt = () => {
      server.once('error', (e) => {
        if (e.code !== 'EADDRINUSE') { console.error(e.message); process.exit(1); }
        // Someone holds the pipe. If it answers, the process is already running and this one is redundant.
        const probe = net.connect(pipe);
        probe.once('connect', () => { probe.destroy(); process.exit(0); });
        probe.once('error', () => {
          // Nobody answers: a process that died left its socket file, or one handing over is still letting go of
          // the pipe. Try again for a few seconds rather than leave its successor unstarted.
          if (Date.now() > deadline) process.exit(1);
          if (process.platform !== 'win32') fs.rmSync(pipe, { force: true });
          setTimeout(attempt, 200);
        });
      });
      server.listen(pipe, () => { if (process.platform !== 'win32') fs.chmodSync(pipe, 0o600); resolve(); });
    };
    attempt();
  });
}
