// Vercel function: GET/PUT /api/state — Mini App sync. See server/handlers.js.
import { getRuntime } from '../server/runtime.js';
import { createStateHandler, json } from '../server/handlers.js';

let handler;

export default {
  async fetch(request) {
    try {
      handler ??= (() => {
        const { store, botToken } = getRuntime();
        return createStateHandler({ store, botToken });
      })();
    } catch (error) {
      console.error('[api/state]', error.message);
      return json(500, { error: 'Server is not configured' });
    }
    return handler(request);
  },
};
