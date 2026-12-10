/**
 * Runs one of this folder's TypeScript tools with the site's own server code
 * (src/lib/talk/*), through Vite's module loader: nothing to install.
 *
 *   node scripts/video-face/run.mjs <tool.ts> [args…]
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('../../', import.meta.url));
const [tool, ...args] = process.argv.slice(2);
if (!tool) {
  console.error('usage: node scripts/video-face/run.mjs <tool.ts> [args…]');
  process.exit(2);
}
// `@persona/…` is your content, wherever PERSONA_DIR puts it (as in astro.config.mjs).
const persona = path.resolve(root, (process.env.PERSONA_DIR ?? 'persona').replace(/\/$/, ''));
const server = await createServer({
  root,
  configFile: false,
  logLevel: 'error',
  appType: 'custom',
  resolve: { alias: { '@persona': persona } },
  // No dev server: nothing to watch, and no socket (two of these at once would want the same port).
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
});
let code = 0;
try {
  const mod = await server.ssrLoadModule(path.resolve(tool));
  code = (await mod.main(args)) ?? 0;
} catch (err) {
  console.error(err);
  code = 1;
} finally {
  await server.close();
}
process.exit(code);
