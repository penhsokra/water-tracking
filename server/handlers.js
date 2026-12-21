/**
 * handlers.js
 * HTTP handlers written as (Request) => Response, so the same code runs as
 * Vercel functions (api/*.js) and inside the Node server (http.js).
 *
 *   state     GET/PUT /api/state      Mini App sync (auth: Telegram initData)
 *   webhook   POST    /api/telegram   Telegram updates (auth: secret token header)
 *   cron      GET/POST /api/cron      send due reminders (auth: Bearer CRON_SECRET)
 */

import { timingSafeEqual } from 'node:crypto';
import { validateInitData } from './telegram-auth.js';
import { mergeUpload, SYNC_KEYS } from './core.js';

export const MAX_BODY_BYTES = 2 * 1024 * 1024;
const NO_STORE = { 'Cache-Control': 'no-store' };

export const json = (status, body) => Response.json(body, { status, headers: NO_STORE });
const pick = (data) => Object.fromEntries(SYNC_KEYS.map((key) => [key, data[key] ?? null]));

/** Constant-time comparison of two secrets. */
export function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
}

/** Read a JSON body with a size limit. Throws { status } errors. */
export async function readJson(request, limit = MAX_BODY_BYTES) {
  const declared = Number(request.headers.get('content-length'));
  if (declared > limit) throw Object.assign(new Error('Body too large'), { status: 413 });
  const text = await request.text();
  if (Buffer.byteLength(text) > limit) throw Object.assign(new Error('Body too large'), { status: 413 });
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error('Invalid JSON'), { status: 400 });
  }
}

/** Wrap a handler: { status } errors become JSON replies, anything else a 500. */
function guarded(handler, log) {
  return async (request) => {
    try {
      return await handler(request);
    } catch (error) {
      if (error.status) return json(error.status, { error: error.message });
      log.error('[api]', error);
      return json(500, { error: 'Server error' });
    }
  };
}

/**
 * GET  -> { exists, version, data }
 * PUT  <- { baseVersion, timezone, data } -> { version, merged, data? }
 * Every request carries "Authorization: tma <Telegram.WebApp.initData>",
 * verified with the bot token, so users only reach their own data.
 */
export function createStateHandler({ store, botToken, log = console }) {
  return guarded(async (request) => {
    const header = request.headers.get('authorization') ?? '';
    const auth = validateInitData(header.startsWith('tma ') ? header.slice(4) : '', botToken);
    if (!auth.ok) return json(401, { error: auth.error });
    const userId = auth.user.id;

    if (request.method === 'GET') {
      const state = await store.get(userId);
      if (!state || !state.version) return json(200, { exists: false, version: 0, data: null });
      return json(200, { exists: true, version: state.version, data: pick(state.data) });
    }
    if (request.method === 'PUT') {
      const body = await readJson(request);
      const { state, result } = await store.update(userId, (s) => mergeUpload(s, body ?? {}));
      return json(200, { version: state.version, merged: result.merged, data: result.merged ? pick(state.data) : undefined });
    }
    return json(405, { error: 'Method not allowed' });
  }, log);
}

/**
 * Telegram webhook. Telegram sends the secret given to setWebhook in the
 * X-Telegram-Bot-Api-Secret-Token header; anything else is refused.
 * The update is fully handled before replying (serverless functions stop
 * once they reply), and the reply is always 200 so Telegram does not retry.
 */
export function createWebhookHandler({ bot, secret, log = console }) {
  return guarded(async (request) => {
    if (request.method !== 'POST') return json(405, { error: 'Method not allowed' });
    if (!secret || !safeEqual(request.headers.get('x-telegram-bot-api-secret-token'), secret)) {
      return json(401, { error: 'Unauthorized' });
    }
    const update = await readJson(request, 1024 * 1024);
    await bot.handleUpdate(update);
    return json(200, { ok: true });
  }, log);
}

/**
 * Reminder check, called every minute by a scheduler (Vercel Cron on Pro,
 * or a free external cron service) with "Authorization: Bearer <CRON_SECRET>".
 */
export function createCronHandler({ bot, secret, log = console }) {
  return guarded(async (request) => {
    if (request.method !== 'GET' && request.method !== 'POST') return json(405, { error: 'Method not allowed' });
    const header = request.headers.get('authorization') ?? '';
    if (!secret || !safeEqual(header, `Bearer ${secret}`)) return json(401, { error: 'Unauthorized' });
    const sent = await bot.checkReminders();
    return json(200, { ok: true, sent });
  }, log);
}
