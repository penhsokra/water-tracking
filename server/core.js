/**
 * core.js
 * Water logic for the bot server, built on the SAME modules as the web app
 * (validation, progress, schedule status, reminder rules) — no duplicated rules.
 *
 * A user's state mirrors the web app's LocalStorage keys:
 *   { userId, version, timezone, chatId, canMessage,
 *     data: { mywater_entries, mywater_schedule, mywater_goal, mywater_reminders,
 *             mywater_history, mywater_schedule_backup },
 *     entryAddedAt: { [entryId]: version }, firedLog: { date, keys[] } }
 */

import {
  STORAGE_KEYS, ENTRY_LIMITS, createDefaultSchedule, sanitizeEntries, sanitizeGoal,
  sanitizeHistory, sanitizeReminders, sanitizeSchedule,
} from '../js/storage.js';
import { computeProgress, sumMl } from '../js/water-tracker.js';
import { buildStatusList } from '../js/drinking-schedule.js';
import { findDueReminder, findNextReminderTime } from '../js/reminder.js';
import {
  createId, formatMl, formatTime12, minutesOfDay, minutesToTime, parseIntInRange, toDateKey,
} from '../js/utils.js';

/** The keys that are synced between the Mini App and the server. */
export const SYNC_KEYS = Object.freeze([
  STORAGE_KEYS.entries, STORAGE_KEYS.schedule, STORAGE_KEYS.goal,
  STORAGE_KEYS.reminders, STORAGE_KEYS.history, STORAGE_KEYS.scheduleBackup,
]);

/* ---------------------------------------------------------------------------
 * Time zones
 * ------------------------------------------------------------------------- */

export function isValidTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || !timeZone) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * A Date whose *local* fields (getHours, getDate…) equal the wall-clock time
 * in `timeZone`. The server runs with TZ=UTC, so the shared app helpers
 * (toDateKey, minutesOfDay…) then work in the user's own time zone.
 */
export function zonedNow(timeZone, instant = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: isValidTimeZone(timeZone) ? timeZone : 'UTC',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(instant).map((p) => [p.type, p.value]));
  return new Date(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
}

/* ---------------------------------------------------------------------------
 * User state
 * ------------------------------------------------------------------------- */

export function createUserState(userId) {
  return {
    userId,
    version: 0,
    timezone: 'UTC',
    chatId: userId, // private chat id == user id
    canMessage: null, // null = unknown, false = user blocked the bot / never started it
    data: {},
    entryAddedAt: {},
    firedLog: { date: '', keys: [] },
  };
}

/** Validate synced data with the web app's own sanitizers. */
export function sanitizeSyncData(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const asList = (value) => (Array.isArray(value) ? sanitizeSchedule(value) : null);
  return {
    [STORAGE_KEYS.entries]: sanitizeEntries(src[STORAGE_KEYS.entries]),
    [STORAGE_KEYS.schedule]: asList(src[STORAGE_KEYS.schedule]),
    [STORAGE_KEYS.goal]: sanitizeGoal(src[STORAGE_KEYS.goal]),
    [STORAGE_KEYS.reminders]: sanitizeReminders(src[STORAGE_KEYS.reminders]),
    [STORAGE_KEYS.history]: sanitizeHistory(src[STORAGE_KEYS.history]),
    [STORAGE_KEYS.scheduleBackup]: asList(src[STORAGE_KEYS.scheduleBackup]),
  };
}

/**
 * Apply an upload from the Mini App.
 *
 * Everything except entries: the app's copy wins (it is the only editor).
 * Entries: three-way merge so nothing is lost —
 *   - entries the app sends are kept;
 *   - entries the BOT added after the app's last download (baseVersion) are kept
 *     even though the app doesn't know them yet;
 *   - older server entries missing from the upload were deleted in the app.
 * sanitizeEntries() then removes any duplicate schedule completion (no double counting).
 *
 * @returns {{ merged: boolean }} merged=true when the app must take the server's result.
 */
export function mergeUpload(state, { baseVersion, data, timezone }) {
  const incoming = sanitizeSyncData(data);
  const base = Number.isInteger(baseVersion) ? baseVersion : 0;
  const clientEntries = incoming[STORAGE_KEYS.entries];
  const clientIds = new Set(clientEntries.map((e) => e.id));
  const serverOnly = (state.data[STORAGE_KEYS.entries] ?? [])
    .filter((e) => !clientIds.has(e.id) && (state.entryAddedAt[e.id] ?? 0) > base);
  const entries = sanitizeEntries([...clientEntries, ...serverOnly]);

  const nextVersion = state.version + 1;
  for (const entry of entries) {
    if (!(entry.id in state.entryAddedAt)) state.entryAddedAt[entry.id] = nextVersion;
  }
  const keptIds = new Set(entries.map((e) => e.id));
  for (const id of Object.keys(state.entryAddedAt)) if (!keptIds.has(id)) delete state.entryAddedAt[id];

  state.data = { ...incoming, [STORAGE_KEYS.entries]: entries };
  state.version = nextVersion;
  if (isValidTimeZone(timezone)) state.timezone = timezone;
  return { merged: serverOnly.length > 0 || entries.length !== clientEntries.length };
}

/* ---------------------------------------------------------------------------
 * Today's view of a user (same rules as the app)
 * ------------------------------------------------------------------------- */

export function getToday(state, instant = new Date()) {
  const now = zonedNow(state.timezone, instant);
  const dateKey = toDateKey(now);
  const entries = (state.data[STORAGE_KEYS.entries] ?? []).filter((e) => e.date === dateKey);
  const goalMl = sanitizeGoal(state.data[STORAGE_KEYS.goal]).targetMl;
  const schedule = state.data[STORAGE_KEYS.schedule] ?? createDefaultSchedule();
  const settings = sanitizeReminders(state.data[STORAGE_KEYS.reminders]);
  const statusList = buildStatusList(schedule, entries, now);
  const progress = computeProgress(sumMl(entries), goalMl);
  return { now, dateKey, entries, goalMl, schedule, settings, statusList, progress };
}

/**
 * Record a drink from the bot (quick add or a schedule item's "Done" button).
 * @returns {{ ok: boolean, reason?: string, entry?: object, today: object, goalJustReached?: boolean }}
 */
export function recordDrink(state, { amountMl, source = 'quick_add', scheduleItemId = null }, instant = new Date()) {
  const before = getToday(state, instant);
  const amount = parseIntInRange(amountMl, ENTRY_LIMITS.min, ENTRY_LIMITS.max);
  if (amount === null) return { ok: false, reason: 'invalid_amount', today: before };
  if (scheduleItemId && before.entries.some((e) => e.scheduleItemId === scheduleItemId)) {
    return { ok: false, reason: 'already_done', today: before }; // never count twice
  }
  const entry = {
    id: createId('entry'),
    amountMl: amount,
    timestamp: instant.toISOString(),
    date: before.dateKey,
    source: scheduleItemId ? 'schedule' : source,
    scheduleItemId: scheduleItemId || null,
  };
  state.version += 1;
  state.data[STORAGE_KEYS.entries] = [...(state.data[STORAGE_KEYS.entries] ?? []), entry];
  state.entryAddedAt[entry.id] = state.version;
  const after = getToday(state, instant);
  return { ok: true, entry, today: after, goalJustReached: !before.progress.goalReached && after.progress.goalReached };
}

/** Turn reminders on/off from the bot. */
export function setRemindersEnabled(state, enabled) {
  const settings = sanitizeReminders(state.data[STORAGE_KEYS.reminders]);
  state.data[STORAGE_KEYS.reminders] = { ...settings, enabled: Boolean(enabled) };
  state.version += 1;
}

/**
 * Is a reminder due for this user right now? Marks it as sent (per day) so it
 * is delivered at most once, exactly like the web app's reminder log.
 */
export function takeDueReminder(state, instant = new Date()) {
  const today = getToday(state, instant);
  if (state.firedLog.date !== today.dateKey) state.firedLog = { date: today.dateKey, keys: [] };
  const reminder = findDueReminder({
    now: today.now,
    settings: today.settings,
    scheduleStatus: today.statusList,
    progress: today.progress,
    firedKeys: new Set(state.firedLog.keys),
  });
  if (!reminder) return null;
  state.firedLog.keys = [...state.firedLog.keys, reminder.key].slice(-200);
  const item = today.statusList.find((i) => i.id === reminder.itemId);
  return { reminder, item, today };
}

/* ---------------------------------------------------------------------------
 * Message text
 * ------------------------------------------------------------------------- */

export function progressBar(fraction, width = 10) {
  const filled = Math.round(Math.min(Math.max(fraction, 0), 1) * width);
  return '▓'.repeat(filled) + '░'.repeat(width - filled);
}

export function statusText(today) {
  const p = today.progress;
  const active = today.statusList.filter((i) => i.enabled);
  const done = active.filter((i) => i.completed).length;
  const next = findNextReminderTime({
    now: today.now, settings: { ...today.settings, enabled: true }, scheduleStatus: today.statusList, progress: p,
  });
  const lines = [
    `💧 ${formatMl(p.totalMl)} / ${formatMl(p.goalMl)} (${p.percent}%)`,
    progressBar(p.fraction),
    p.goalReached ? '🎉 Daily goal reached!' : `${formatMl(p.remainingMl)} to go`,
    `Schedule: ${done} of ${active.length} done`,
  ];
  if (next) {
    const item = today.statusList.find((i) => i.time === next);
    lines.push(`Next: ${formatTime12(next)}${item ? ` · ${formatMl(item.amountMl)}` : ''}`);
  }
  if (!today.settings.enabled) lines.push('🔕 Reminders are off');
  return lines.join('\n');
}

export function reminderText({ reminder, item, today }) {
  const lines = [`💧 ${reminder.title}`];
  if (item) lines.push(`${formatTime12(item.time)}${item.description ? ` · ${item.description}` : ''}`);
  lines.push(`${formatMl(today.progress.remainingMl)} left to reach today’s goal.`);
  return lines.join('\n');
}

/** "✅ Recorded 250 ml at 10:02 AM" + status. Time shown in the user's time zone. */
export function recordedText(entry, today) {
  const at = formatTime12(minutesToTime(minutesOfDay(today.now)));
  return `✅ Recorded ${formatMl(entry.amountMl)} at ${at}\n${statusText(today)}`;
}
