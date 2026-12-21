/**
 * runtime.js
 * Builds the store and bot from environment variables. Shared by the Vercel
 * functions (api/*.js), the Node server (index.js) and scripts/telegram-setup.mjs.
 *
 *   BOT_TOKEN        required  token from @BotFather
 *   PUBLIC_URL       Mini App URL (https://…/). On Vercel it defaults to the
 *                    project's production domain.
 *   WEBHOOK_SECRET   webhook mode: secret Telegram sends with every update
 *   CRON_SECRET      secret the reminder scheduler sends to /api/cron
 *   KV_REST_API_URL / KV_REST_API_TOKEN (or UPSTASH_REDIS_REST_URL / _TOKEN)
 *                    Upstash Redis; required on Vercel
 *   DATA_DIR         file storage directory when Redis is not configured
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TelegramApi, createBot } from './bot.js';
import { FileStore } from './store.js';
import { RedisStore, redisConfigFromEnv } from './redis-store.js';

process.env.TZ = 'UTC'; // all time-zone math is explicit (see core.js zonedNow)

const here = path.dirname(fileURLToPath(import.meta.url));

export function publicUrlFromEnv(env = process.env) {
  const explicit = env.PUBLIC_URL?.trim();
  if (explicit) return explicit.replace(/\/?$/, '/');
  const vercelDomain = env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  return vercelDomain ? `https://${vercelDomain}/` : '';
}

export function createStoreFromEnv(env = process.env) {
  const redis = redisConfigFromEnv(env);
  if (redis) return { store: new RedisStore(redis), kind: 'redis' };
  if (env.VERCEL) {
    throw new Error('No database: add Upstash Redis to this Vercel project (Storage tab) so KV_REST_API_URL and KV_REST_API_TOKEN are set, then redeploy.');
  }
  return { store: new FileStore(env.DATA_DIR || path.join(here, '..', 'data')), kind: 'file' };
}

let cached = null;

/** Store, Telegram client and bot, created once per process (warm functions reuse them). */
export function getRuntime(env = process.env) {
  if (cached) return cached;
  const botToken = env.BOT_TOKEN?.trim();
  if (!botToken) throw new Error('BOT_TOKEN is not set.');
  const { store, kind } = createStoreFromEnv(env);
  const publicUrl = publicUrlFromEnv(env);
  const api = new TelegramApi(botToken);
  const bot = createBot({ api, store, publicUrl: publicUrl.startsWith('https://') ? publicUrl : '' });
  cached = {
    botToken,
    store,
    storeKind: kind,
    api,
    bot,
    publicUrl,
    webhookSecret: env.WEBHOOK_SECRET?.trim() ?? '',
    cronSecret: env.CRON_SECRET?.trim() ?? '',
  };
  return cached;
}
