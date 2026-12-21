/**
 * index.js — Water Tracking bot as one long-running Node server (VPS, Render, Docker…).
 * Uses long polling and an in-process reminder timer.
 *
 * On Vercel this file is not used — see api/ and TELEGRAM.md ("Deploy on Vercel").
 * Note: starting this server removes any webhook, so do not run it with the
 * same token as a Vercel deployment.
 *
 * Environment: see .env.example and server/runtime.js.
 * Start:  npm start   (Node 22.9+, no dependencies)
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRuntime } from './runtime.js';
import { createHttpServer } from './http.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;

let runtime;
try {
  runtime = getRuntime();
} catch (error) {
  console.error(`${error.message} Copy .env.example to .env and fill it in.`);
  process.exit(1);
}
const { store, storeKind, bot, botToken, publicUrl } = runtime;

if (!publicUrl.startsWith('https://')) {
  console.warn('PUBLIC_URL is missing or not https:// — the "Open Water Tracking" button and menu button will not work.');
}

const server = createHttpServer({ store, botToken, webRoot: path.join(here, '..') });
const users = (await store.listUserIds()).length;
server.listen(PORT, () => console.log(`[http] listening on :${PORT} (${storeKind} store, ${users} users)`));

try {
  const me = await bot.setup();
  console.log(`[bot] @${me.username} ready (long polling)`);
} catch (error) {
  console.error('[bot] setup failed (check BOT_TOKEN):', error.message);
  process.exit(1);
}
bot.startReminders();
bot.startPolling();

const shutdown = () => {
  console.log('Shutting down…');
  bot.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
