/**
 * Container entry point. Some hosts (Railway, for one) mount volumes owned by root, but the site
 * runs as the unprivileged `node` user. Started as root, this hands the
 * folders on the volume (the journal's JOURNAL_DIR, the video face's
 * AVATAR_DIR, the visits' STATS_DIR) to `node`, drops to that user, then starts the server. Started
 * as anyone else, it just starts the server.
 */
import fs from 'node:fs';

if (typeof process.getuid === 'function' && process.getuid() === 0) {
  for (const name of ['JOURNAL_DIR', 'AVATAR_DIR', 'STATS_DIR']) {
    const dir = process.env[name]?.trim();
    if (!dir) continue;
    try {
      fs.mkdirSync(dir, { recursive: true });
      // The node user in the node:* images.
      fs.chownSync(dir, 1000, 1000);
    } catch (err) {
      console.warn(`entry: couldn't prepare ${name} (${err.message})`);
    }
  }
  process.setgroups?.([1000]);
  process.setgid(1000);
  process.setuid(1000);
}

await import('./server.mjs');
