/**
 * bot.js
 * Telegram Bot API client, command/button handlers, and the reminder check.
 *
 * Commands:  /start  /today  /reminders
 * Buttons:   +250 ml, +500 ml, ✓ Done (on reminders), reminders on/off, Open app (Mini App)
 *
 * Reminders are sent by the server, so they arrive even when Telegram or the
 * Mini App is closed. The same rules as the web app apply: schedule times,
 * skip completed/paused items, nothing after the goal is reached, once per day.
 *
 * Updates arrive either by long polling (a normal server: startPolling) or by
 * webhook (Vercel: api/telegram.js calls handleUpdate). Reminders are checked
 * by a timer (startReminders) or by a scheduler calling api/cron.js.
 *
 * State changes go through store.update() first; Telegram messages are sent
 * only after the change is saved.
 */

import {
  getToday, recordDrink, recordedText, reminderText, setRemindersEnabled, statusText, takeDueReminder,
} from './core.js';
import { formatMl } from '../js/utils.js';

export class TelegramError extends Error {
  constructor(method, code, description) {
    super(`Telegram ${method} failed: ${code} ${description}`);
    this.code = code;
    this.description = description;
  }
}

export class TelegramApi {
  #base;
  #fetch;

  constructor(token, fetchImpl = globalThis.fetch) {
    this.#base = `https://api.telegram.org/bot${token}`;
    this.#fetch = fetchImpl;
  }

  async call(method, params = {}, { signal } = {}) {
    const res = await this.#fetch(`${this.#base}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal,
    });
    const body = await res.json().catch(() => ({ ok: false, error_code: res.status, description: res.statusText }));
    if (!body.ok) throw new TelegramError(method, body.error_code, body.description);
    return body.result;
  }
}

const QUICK_AMOUNTS = [250, 500];
const REMINDER_CHECK_MS = 30_000;
const REMINDER_CONCURRENCY = 8;
const GOAL_TEXT = '🎉 Daily goal reached! Great job staying hydrated.';
export const ALLOWED_UPDATES = ['message', 'callback_query'];
export const BOT_COMMANDS = [
  { command: 'today', description: 'Today\'s progress' },
  { command: 'reminders', description: 'Turn reminders on/off' },
  { command: 'start', description: 'Welcome & open the app' },
];

/**
 * @param {{ api: TelegramApi, store: import('./store.js').FileStore, publicUrl?: string,
 *           clock?: () => Date, log?: Console }} deps
 */
export function createBot({ api, store, publicUrl = '', clock = () => new Date(), log = console }) {
  const openAppButton = () => (publicUrl ? [{ text: '📱 Open Water Tracking', web_app: { url: publicUrl } }] : []);

  const statusKeyboard = () => ({
    inline_keyboard: [
      QUICK_AMOUNTS.map((ml) => ({ text: `+${ml} ml`, callback_data: `add:${ml}` })),
      openAppButton(),
    ].filter((row) => row.length),
  });

  const reminderKeyboard = (item, dateKey) => ({
    inline_keyboard: [
      [{ text: `✓ Done · ${formatMl(item.amountMl)}`, callback_data: `done:${dateKey}:${item.id}` }],
      openAppButton(),
    ].filter((row) => row.length),
  });

  const remindersKeyboard = (enabled) => ({
    inline_keyboard: [[enabled
      ? { text: '🔕 Turn reminders off', callback_data: 'rem:off' }
      : { text: '🔔 Turn reminders on', callback_data: 'rem:on' }]],
  });

  const remindersText = (enabled) => (enabled
    ? '🔔 Reminders are on. I message you at the times in Today\'s schedule.'
    : '🔕 Reminders are off.');

  /** Send a message; remembers when the user has blocked the bot. */
  async function send(state, text, extra = {}) {
    try {
      const message = await api.call('sendMessage', { chat_id: state.chatId, text, ...extra });
      if (state.canMessage !== true) await store.update(state.userId, (s) => { s.canMessage = true; });
      return message;
    } catch (error) {
      if (error instanceof TelegramError && error.code === 403) {
        // Blocked, or never started: stop trying until /start.
        await store.update(state.userId, (s) => { s.canMessage = false; });
        return null;
      }
      throw error;
    }
  }

  /* ---- Commands ---------------------------------------------------------- */

  async function onMessage(message) {
    if (message.chat?.type !== 'private' || !message.from) return;
    const command = (message.text ?? '').trim().split(/[\s@]/)[0].toLowerCase();
    const { state } = await store.update(message.from.id, (s) => {
      s.chatId = message.chat.id;
      if (command === '/start') s.canMessage = true;
    });

    if (command === '/start') {
      const name = message.from.first_name ? `, ${message.from.first_name}` : '';
      await send(state, [
        `Hi${name}! 💧 I'm Water Tracking, your daily water reminder.`,
        '',
        '• Tap “Open Water Tracking” to track drinks, edit your schedule and settings.',
        '• I\'ll message you at your schedule times, even when the app is closed. Tap ✓ Done to record the drink.',
        '',
        'Commands: /today – progress · /reminders – turn reminders on/off',
      ].join('\n'), { reply_markup: { inline_keyboard: [openAppButton()].filter((r) => r.length) } });
      return;
    }
    if (command === '/today') {
      await send(state, statusText(getToday(state, clock())), { reply_markup: statusKeyboard() });
      return;
    }
    if (command === '/reminders') {
      const { settings } = getToday(state, clock());
      await send(state, remindersText(settings.enabled), { reply_markup: remindersKeyboard(settings.enabled) });
      return;
    }
    await send(state, 'Try /today to see your progress, or tap “Open Water Tracking”.', { reply_markup: statusKeyboard() });
  }

  /* ---- Buttons ----------------------------------------------------------- */

  async function onCallback(query) {
    const answer = (text) => api.call('answerCallbackQuery', { callback_query_id: query.id, text }).catch(() => {});
    const userId = query.from.id;
    const message = query.message;
    const edit = (text, replyMarkup) => (message
      ? api.call('editMessageText', {
        chat_id: message.chat.id, message_id: message.message_id, text, reply_markup: replyMarkup,
      }).catch((error) => {
        if (!String(error.description).includes('message is not modified')) log.warn('[bot] edit failed:', error.message);
      })
      : null);
    const [action, ...args] = String(query.data ?? '').split(':');
    const now = clock();

    // Both "add" and "done" record a drink; the update function only changes
    // the copy it is given, so it is safe to retry.
    const record = async (decide) => {
      const { state, result } = await store.update(userId, decide);
      if (!result.ok) return { state, result };
      await answer(`${action === 'add' ? 'Added' : 'Recorded'} ${formatMl(result.entry.amountMl)} 💧`);
      await edit(recordedText(result.entry, result.today), statusKeyboard());
      if (result.goalJustReached) await send(state, GOAL_TEXT);
      return { state, result };
    };

    if (action === 'add') {
      const { result } = await record((s) => recordDrink(s, { amountMl: Number(args[0]), source: 'quick_add' }, now));
      if (!result.ok) return answer('Could not record that amount.');
      return null;
    }

    if (action === 'done') {
      const dateKey = args[0];
      const itemId = args.slice(1).join(':');
      const { result } = await record((s) => {
        const today = getToday(s, now);
        if (dateKey !== today.dateKey) return { ok: false, reason: 'old_day' };
        const item = today.schedule.find((i) => i.id === itemId);
        if (!item) return { ok: false, reason: 'missing' };
        return recordDrink(s, { amountMl: item.amountMl, scheduleItemId: item.id }, now);
      });
      if (result.ok) return null;
      if (result.reason === 'old_day') return answer('This reminder was for an earlier day.');
      if (result.reason === 'missing') return answer('This drink is no longer in your schedule.');
      if (result.reason === 'already_done') {
        await answer('Already recorded — not counted twice ✅');
        return edit(`✅ Already recorded\n${statusText(result.today)}`, statusKeyboard());
      }
      return answer('Could not record this drink.');
    }

    if (action === 'rem') {
      const enabled = args[0] === 'on';
      await store.update(userId, (s) => { setRemindersEnabled(s, enabled); });
      await answer(enabled ? 'Reminders on 🔔' : 'Reminders off 🔕');
      return edit(remindersText(enabled), remindersKeyboard(enabled));
    }
    return answer();
  }

  /** Handle one Telegram update. Errors are logged, never thrown. */
  async function handleUpdate(update) {
    try {
      if (Number.isInteger(update?.update_id) && !(await store.claimUpdate(update.update_id))) {
        return; // Telegram re-sent an update that was already handled
      }
      if (update.message) await onMessage(update.message);
      else if (update.callback_query) await onCallback(update.callback_query);
    } catch (error) {
      log.error('[bot] update failed:', error);
    }
  }

  /* ---- Reminders --------------------------------------------------------- */

  /**
   * Send every reminder that is due now. Returns how many were sent.
   * All users are read at once and only users with something to save are
   * updated, so a check every minute costs few database requests.
   */
  async function checkReminders() {
    const instant = clock();
    const allIds = await store.listUserIds();
    const states = await store.getMany(allIds);
    const userIds = allIds.filter((id, i) => {
      const state = states[i];
      if (!state || state.canMessage === false) return false;
      const before = JSON.stringify(state);
      return takeDueReminder(state, instant) !== null || JSON.stringify(state) !== before;
    });
    let sent = 0;
    const checkUser = async (userId) => {
      try {
        // Saved as "sent" before sending: never delivered twice, even when two
        // checks overlap or the function stops halfway.
        const { state, result: due } = await store.update(userId, (s) => (
          s.canMessage === false ? null : takeDueReminder(s, instant)));
        if (!due) return;
        const ok = await send(state, reminderText(due), { reply_markup: reminderKeyboard(due.item, due.today.dateKey) });
        if (ok) sent += 1;
      } catch (error) {
        log.error(`[bot] reminder to ${userId} failed:`, error.message);
      }
    };
    for (let i = 0; i < userIds.length; i += REMINDER_CONCURRENCY) {
      await Promise.all(userIds.slice(i, i + REMINDER_CONCURRENCY).map(checkUser));
    }
    return sent;
  }

  let reminderTimer = null;
  function startReminders() {
    if (reminderTimer) return; // only one loop
    const tick = () => checkReminders().catch((error) => log.error('[bot] reminder loop:', error));
    tick();
    reminderTimer = setInterval(tick, REMINDER_CHECK_MS);
  }

  /* ---- Setup & long polling --------------------------------------------- */

  /**
   * Register commands and the menu button. Without webhookUrl the webhook is
   * removed (long polling); with it, Telegram POSTs updates to that URL.
   */
  async function setup({ webhookUrl = '', secretToken = '' } = {}) {
    if (webhookUrl) {
      await api.call('setWebhook', {
        url: webhookUrl,
        ...(secretToken ? { secret_token: secretToken } : {}),
        allowed_updates: ALLOWED_UPDATES,
      });
    } else {
      await api.call('deleteWebhook', { drop_pending_updates: false });
    }
    await api.call('setMyCommands', { commands: BOT_COMMANDS });
    if (publicUrl) {
      await api.call('setChatMenuButton', {
        menu_button: { type: 'web_app', text: 'Water Tracking', web_app: { url: publicUrl } },
      });
    }
    return api.call('getMe');
  }

  let polling = false;
  async function startPolling() {
    if (polling) return;
    polling = true;
    let offset = 0;
    let delay = 1000;
    while (polling) {
      try {
        const updates = await api.call('getUpdates', { offset, timeout: 30, allowed_updates: ALLOWED_UPDATES });
        delay = 1000;
        for (const update of updates) {
          offset = update.update_id + 1;
          await handleUpdate(update);
        }
      } catch (error) {
        if (error instanceof TelegramError && error.code === 409) {
          log.error('[bot] A webhook is set or another instance is polling with this token. Run only one server.');
        } else {
          log.error('[bot] polling error:', error.message);
        }
        await new Promise((resolve) => { setTimeout(resolve, delay); });
        delay = Math.min(delay * 2, 30_000);
      }
    }
  }
  const stop = () => {
    polling = false;
    clearInterval(reminderTimer);
    reminderTimer = null;
  };

  return { handleUpdate, checkReminders, startReminders, setup, startPolling, stop };
}
