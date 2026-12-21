// Vercel function: GET/POST /api/cron — send due reminders. Call it every minute
// with "Authorization: Bearer <CRON_SECRET>". See server/handlers.js.
import { getRuntime } from '../server/runtime.js';
import { createCronHandler, json } from '../server/handlers.js';

let handler;

export default {
  async fetch(request) {
    try {
      handler ??= (() => {
        const { bot, cronSecret } = getRuntime();
        if (!cronSecret) throw new Error('CRON_SECRET is not set.');
        return createCronHandler({ bot, secret: cronSecret });
      })();
    } catch (error) {
      console.error('[api/cron]', error.message);
      return json(500, { error: 'Server is not configured' });
    }
    return handler(request);
  },
};
