/**
 * telegram-auth.js
 * Validates Telegram Mini App launch data (Telegram.WebApp.initData).
 *
 * Telegram signs initData with a key derived from the bot token, so a valid
 * signature proves the request comes from that Telegram user inside our bot.
 * https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

/** initData older than this is rejected (the user simply reopens the Mini App). */
export const INIT_DATA_MAX_AGE_SECONDS = 24 * 60 * 60;

/**
 * @param {string} initData   raw query string from Telegram.WebApp.initData
 * @param {string} botToken
 * @returns {{ ok: true, user: { id: number, first_name?: string } } | { ok: false, error: string }}
 */
export function validateInitData(initData, botToken, { now = Date.now(), maxAgeSeconds = INIT_DATA_MAX_AGE_SECONDS } = {}) {
  if (typeof initData !== 'string' || !initData) return { ok: false, error: 'Missing Telegram init data.' };
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return { ok: false, error: 'Invalid signature.' };
  params.delete('hash');

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
  const secretKey = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expected = createHmac('sha256', secretKey).update(dataCheckString).digest();
  if (!timingSafeEqual(expected, Buffer.from(hash, 'hex'))) return { ok: false, error: 'Invalid signature.' };

  const authDate = Number(params.get('auth_date'));
  if (!Number.isFinite(authDate) || now / 1000 - authDate > maxAgeSeconds) {
    return { ok: false, error: 'Session expired. Please reopen the app from Telegram.' };
  }

  let user;
  try {
    user = JSON.parse(params.get('user') ?? 'null');
  } catch {
    user = null;
  }
  if (!user || !Number.isSafeInteger(user.id)) return { ok: false, error: 'No Telegram user in init data.' };
  return { ok: true, user };
}

/** Build signed initData (used by tests to simulate Telegram). */
export function signInitData(fields, botToken) {
  const params = new URLSearchParams(fields);
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
  const secretKey = createHmac('sha256', 'WebAppData').update(botToken).digest();
  params.set('hash', createHmac('sha256', secretKey).update(dataCheckString).digest('hex'));
  return params.toString();
}
