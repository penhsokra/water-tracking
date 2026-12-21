// Vercel function: POST /api/telegram — Telegram webhook. See server/handlers.js.
import { getRuntime } from '../server/runtime.js';
import { createWebhookHandler, json } from '../server/handlers.js';

let handler;

export default {
  async fetch(request) {
    try {
      handler ??= (() => {
        const { bot, webhookSecret } = getRuntime();
        if (!webhookSecret) throw new Error('WEBHOOK_SECRET is not set.');
        return createWebhookHandler({ bot, secret: webhookSecret });
      })();
    } catch (error) {
      console.error('[api/telegram]', error.message);
      return json(500, { error: 'Server is not configured' });
    }
    return handler(request);
  },
};
