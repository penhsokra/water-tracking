/**
 * storage.js
 * The only module that talks to LocalStorage.
 *
 * Every load* function validates what it reads: corrupt JSON, wrong types or
 * out-of-range values are repaired or replaced with safe defaults, so a bad
 * value in LocalStorage can never crash the app.
 */

import {
  DATE_KEY_RE, TIME_RE, isPlainObject, toDateKey, timeToMinutes,
} from './utils.js';

export const STORAGE_KEYS = Object.freeze({
  entries: 'mywater_entries',
  schedule: 'mywater_schedule',
  goal: 'mywater_goal',
  reminders: 'mywater_reminders',
  history: 'mywater_history',
  reminderLog: 'mywater_reminder_log',
  scheduleBackup: 'mywater_schedule_backup',
});

export const DEFAULT_GOAL_ML = 1500;
export const GOAL_LIMITS = Object.freeze({ min: 250, max: 10000 });
export const ENTRY_LIMITS = Object.freeze({ min: 1, max: 3000 });
export const ENTRY_SOURCES = Object.freeze(['quick_add', 'custom', 'schedule']);
export const INTERVAL_OPTIONS = Object.freeze([15, 30, 45, 60, 90, 120, 180, 240]);

const DEFAULT_SCHEDULE_ROWS = [
  ['08:00', 250, 'After waking up'],
  ['10:00', 250, 'Mid-morning'],
  ['12:00', 250, 'Around lunchtime'],
  ['14:00', 250, 'Afternoon'],
  ['16:00', 250, 'Afternoon break'],
  ['18:00', 250, 'Early evening'],
];

/**
 * A fresh copy of the default schedule. Ids are deterministic so that the
 * link between a completed default item and its water entry survives a
 * refresh even if the schedule was never explicitly saved.
 */
export function createDefaultSchedule() {
  return DEFAULT_SCHEDULE_ROWS.map(([time, amountMl, description]) => ({
    id: `sched-default-${time.replace(':', '')}`, time, amountMl, description, enabled: true,
  }));
}

export const DEFAULT_REMINDERS = Object.freeze({
  enabled: false, // reminders are opt-in: the user must switch them on.
  soundEnabled: true,
  notificationEnabled: true,
  mode: 'schedule', // 'schedule' = at schedule times, 'interval' = every N minutes
  startTime: '08:00',
  endTime: '18:00',
  intervalMinutes: 60,
});

/* ---------------------------------------------------------------------------
 * Low-level access
 * ------------------------------------------------------------------------- */

let errorListener = null;
const writeListeners = new Set();
/** Called with the key after every successful write/removal (used by Telegram sync). */
export function onStorageWrite(listener) {
  writeListeners.add(listener);
  return () => writeListeners.delete(listener);
}
const notifyWrite = (key) => { for (const listener of writeListeners) listener(key); };
/** Register a callback for write failures (quota exceeded, storage disabled…). */
export function onStorageError(listener) {
  errorListener = listener;
}

function getStore() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null; // Accessing localStorage can throw when cookies/storage are blocked.
  }
}

/** True when LocalStorage can actually be written to. */
export function isStorageAvailable() {
  const store = getStore();
  if (!store) return false;
  try {
    const probe = '__mywater_probe__';
    store.setItem(probe, '1');
    store.removeItem(probe);
    return true;
  } catch {
    return false;
  }
}

/** Returns parsed JSON, or undefined when missing or corrupt. */
function readJSON(key) {
  const store = getStore();
  if (!store) return undefined;
  try {
    const raw = store.getItem(key);
    return raw === null ? undefined : JSON.parse(raw);
  } catch (error) {
    console.warn(`[Water Tracking] Ignoring unreadable data in "${key}".`, error);
    return undefined;
  }
}

function writeJSON(key, value) {
  const store = getStore();
  try {
    if (!store) throw new Error('LocalStorage is not available in this browser.');
    store.setItem(key, JSON.stringify(value));
    notifyWrite(key);
    return true;
  } catch (error) {
    console.error(`[Water Tracking] Could not save "${key}".`, error);
    errorListener?.(error, key);
    return false;
  }
}

function removeKey(key) {
  try {
    getStore()?.removeItem(key);
    notifyWrite(key);
    return true;
  } catch (error) {
    errorListener?.(error, key);
    return false;
  }
}

/* ---------------------------------------------------------------------------
 * Sanitizers (exported for unit tests)
 * ------------------------------------------------------------------------- */

const isIntInRange = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;

export function sanitizeEntry(raw) {
  if (!isPlainObject(raw)) return null;
  const { id, amountMl, timestamp, source, scheduleItemId } = raw;
  if (typeof id !== 'string' || !id) return null;
  if (!isIntInRange(amountMl, ENTRY_LIMITS.min, ENTRY_LIMITS.max)) return null;
  const time = new Date(timestamp);
  if (typeof timestamp !== 'string' || Number.isNaN(time.getTime())) return null;
  // `date` is the local day the drink was recorded on. Older/edited data may
  // lack it, in which case it is derived from the timestamp.
  const date = typeof raw.date === 'string' && DATE_KEY_RE.test(raw.date) ? raw.date : toDateKey(time);
  const safeSource = ENTRY_SOURCES.includes(source) ? source : 'quick_add';
  const safeScheduleId = safeSource === 'schedule' && typeof scheduleItemId === 'string' && scheduleItemId
    ? scheduleItemId : null;
  return {
    id, amountMl, timestamp, date,
    source: safeScheduleId ? 'schedule' : (safeSource === 'schedule' ? 'quick_add' : safeSource),
    scheduleItemId: safeScheduleId,
  };
}

export function sanitizeEntries(raw) {
  if (!Array.isArray(raw)) return [];
  const seenIds = new Set();
  const seenScheduleDays = new Set();
  const result = [];
  for (const item of raw) {
    const entry = sanitizeEntry(item);
    if (!entry || seenIds.has(entry.id)) continue;
    // Never allow the same schedule item to be counted twice on the same day.
    if (entry.scheduleItemId) {
      const key = `${entry.date}|${entry.scheduleItemId}`;
      if (seenScheduleDays.has(key)) continue;
      seenScheduleDays.add(key);
    }
    seenIds.add(entry.id);
    result.push(entry);
  }
  return result;
}

export function sanitizeScheduleItem(raw) {
  if (!isPlainObject(raw)) return null;
  const { id, time, amountMl, description, enabled } = raw;
  if (typeof id !== 'string' || !id) return null;
  if (typeof time !== 'string' || !TIME_RE.test(time)) return null;
  if (!isIntInRange(amountMl, ENTRY_LIMITS.min, ENTRY_LIMITS.max)) return null;
  return {
    id, time, amountMl,
    description: typeof description === 'string' ? description.trim().slice(0, 60) : '',
    enabled: enabled !== false,
  };
}

export function sanitizeSchedule(raw) {
  // Missing or corrupt -> defaults. A valid empty array means the user deleted everything.
  if (!Array.isArray(raw)) return createDefaultSchedule();
  const ids = new Set();
  const items = [];
  for (const entry of raw) {
    const item = sanitizeScheduleItem(entry);
    if (item && !ids.has(item.id)) {
      ids.add(item.id);
      items.push(item);
    }
  }
  return items.sort((a, b) => timeToMinutes(a.time) - timeToMinutes(b.time));
}

export function sanitizeGoal(raw) {
  const target = isPlainObject(raw) ? raw.targetMl : undefined;
  return { targetMl: isIntInRange(target, GOAL_LIMITS.min, GOAL_LIMITS.max) ? target : DEFAULT_GOAL_ML };
}

export function sanitizeReminders(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const pick = (key, valid) => (valid(src[key]) ? src[key] : DEFAULT_REMINDERS[key]);
  const isBool = (v) => typeof v === 'boolean';
  const isTime = (v) => typeof v === 'string' && TIME_RE.test(v);
  const settings = {
    enabled: pick('enabled', isBool),
    soundEnabled: pick('soundEnabled', isBool),
    notificationEnabled: pick('notificationEnabled', isBool),
    mode: pick('mode', (v) => v === 'schedule' || v === 'interval'),
    startTime: pick('startTime', isTime),
    endTime: pick('endTime', isTime),
    intervalMinutes: pick('intervalMinutes', (v) => INTERVAL_OPTIONS.includes(v)),
  };
  if (timeToMinutes(settings.startTime) >= timeToMinutes(settings.endTime)) {
    settings.startTime = DEFAULT_REMINDERS.startTime;
    settings.endTime = DEFAULT_REMINDERS.endTime;
  }
  return settings;
}

export function sanitizeDaySummary(raw, dateKey) {
  if (!isPlainObject(raw) || !DATE_KEY_RE.test(dateKey)) return null;
  const nonNegInt = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);
  const goalMl = isIntInRange(raw.goalMl, GOAL_LIMITS.min, GOAL_LIMITS.max) ? raw.goalMl : DEFAULT_GOAL_ML;
  const totalMl = nonNegInt(raw.totalMl);
  return {
    date: dateKey,
    totalMl,
    drinks: nonNegInt(raw.drinks),
    scheduleCompleted: nonNegInt(raw.scheduleCompleted),
    scheduleTotal: nonNegInt(raw.scheduleTotal),
    goalMl,
    achieved: totalMl >= goalMl,
  };
}

export function sanitizeHistory(raw) {
  const result = {};
  if (!isPlainObject(raw)) return result;
  for (const [key, value] of Object.entries(raw)) {
    const day = sanitizeDaySummary(value, key);
    if (day) result[key] = day;
  }
  return result;
}

export function sanitizeReminderLog(raw) {
  if (!isPlainObject(raw) || typeof raw.date !== 'string' || !Array.isArray(raw.keys)) {
    return { date: '', keys: [] };
  }
  return { date: raw.date, keys: raw.keys.filter((k) => typeof k === 'string').slice(-200) };
}

/* ---------------------------------------------------------------------------
 * Public storage API
 * ------------------------------------------------------------------------- */

export const storage = {
  loadEntries: () => sanitizeEntries(readJSON(STORAGE_KEYS.entries)),
  saveEntries: (entries) => writeJSON(STORAGE_KEYS.entries, entries),

  loadSchedule: () => sanitizeSchedule(readJSON(STORAGE_KEYS.schedule)),
  saveSchedule: (items) => writeJSON(STORAGE_KEYS.schedule, items),

  /** The user's own schedule, kept while an interval-generated one is in use (null = none). */
  loadScheduleBackup: () => {
    const raw = readJSON(STORAGE_KEYS.scheduleBackup);
    return Array.isArray(raw) ? sanitizeSchedule(raw) : null;
  },
  saveScheduleBackup: (items) => (items === null
    ? removeKey(STORAGE_KEYS.scheduleBackup)
    : writeJSON(STORAGE_KEYS.scheduleBackup, items)),

  loadGoal: () => sanitizeGoal(readJSON(STORAGE_KEYS.goal)),
  saveGoal: (goal) => writeJSON(STORAGE_KEYS.goal, goal),

  loadReminders: () => sanitizeReminders(readJSON(STORAGE_KEYS.reminders)),
  saveReminders: (settings) => writeJSON(STORAGE_KEYS.reminders, settings),

  loadHistory: () => sanitizeHistory(readJSON(STORAGE_KEYS.history)),
  saveHistory: (history) => writeJSON(STORAGE_KEYS.history, history),

  loadReminderLog: () => sanitizeReminderLog(readJSON(STORAGE_KEYS.reminderLog)),
  saveReminderLog: (log) => writeJSON(STORAGE_KEYS.reminderLog, log),
};

/** True when a `storage` event key belongs to this app (used for multi-tab sync). */
export const isAppStorageKey = (key) => key === null || Object.values(STORAGE_KEYS).includes(key);
