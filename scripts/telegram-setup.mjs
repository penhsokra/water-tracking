/**
 * Connect the bot to a Vercel deployment (run once after the first deploy,
 * and again if the domain or WEBHOOK_SECRET changes):
 *
 *   npm run telegram:setup
 *
 * Reads BOT_TOKEN, PUBLIC_URL and WEBHOOK_SECRET from .env (or the shell),
 * then sets the webhook to <PUBLIC_URL>api/telegram, the bot commands and
 * the "Water Tracking" menu button. Prints Telegram's webhook status at the end.
 * The token is never printed.
 */

import { TelegramApi, createBot } from '../server/bot.js';
import { MemoryStore } from '../server/store.js';
import { publicUrlFromEnv } from '../server/runtime.js';

const token = process.env.BOT_TOKEN?.trim();
const publicUrl = publicUrlFromEnv();
const secret = process.env.WEBHOOK_SECRET?.trim();

const problems = [];
if (!token) problems.push('BOT_TOKEN is not set.');
if (!publicUrl.startsWith('https://')) problems.push('PUBLIC_URL must be your https:// Vercel address, e.g. https://my-water.vercel.app/');
if (!secret || !/^[A-Za-z0-9_-]{16,256}$/.test(secret)) {
  problems.push('WEBHOOK_SECRET must be 16–256 characters of A–Z, a–z, 0–9, _ or - (same value as in Vercel).');
}
if (problems.length) {
  console.error(problems.map((p) => `✗ ${p}`).join('\n'));
  process.exit(1);
}

const api = new TelegramApi(token);
const bot = createBot({ api, store: new MemoryStore(), publicUrl });
const webhookUrl = new URL('api/telegram', publicUrl).href;

try {
  const me = await bot.setup({ webhookUrl, secretToken: secret });
  const info = await api.call('getWebhookInfo');
  console.log(`✓ @${me.username} now receives updates at ${info.url}`);
  console.log(`✓ Menu button opens ${publicUrl}`);
  if (info.last_error_message) console.log(`! Last webhook error from Telegram: ${info.last_error_message}`);
} catch (error) {
  console.error(`✗ ${error.message}`);
  process.exit(1);
}
