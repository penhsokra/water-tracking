/**
 * telegram.js
 * Telegram Mini App integration. Inactive in a normal browser.
 *
 * Inside Telegram:
 *   - LocalStorage stays the app's working copy (all other modules unchanged);
 *   - on start, the user's data is downloaded from the bot server;
 *   - every local write is uploaded (debounced) to the server;
 *   - the server merges drinks recorded from bot messages ("✓ Done") and the
 *     app picks them up when it regains focus or on the heartbeat;
 *   - reminders are sent by the bot as Telegram messages, not by this page.
 */

import { STORAGE_KEYS, onStorageWrite } from './storage.js';

const TELEGRAM_SCRIPT = 'https://telegram.org/js/telegram-web-app.js';
const SYNC_KEYS = [
  STORAGE_KEYS.entries, STORAGE_KEYS.schedule, STORAGE_KEYS.goal,
  STORAGE_KEYS.reminders, STORAGE_KEYS.history, STORAGE_KEYS.scheduleBackup,
];
const PUSH_DELAY_MS = 600;

let tg = null;
let version = 0;
let pushTimer = null;
let dirty = false;
let queue = Promise.resolve();
let onRemoteChange = () => {};
let onSyncError = () => {};

/** Was this page opened by Telegram? (checked without loading any script) */
function launchedFromTelegram() {
  try {
    return /[#&]tgWebAppData=/.test(window.location.hash)
      || Boolean(window.sessionStorage.getItem('__telegram__initParams'));
  } catch {
    return false;
  }
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.onload = resolve;
    script.onerror = () => reject(new Error('Could not load Telegram Web App script.'));
    document.head.append(script);
  });
}

/** Returns true when running as a Telegram Mini App with valid launch data. */
export async function initTelegram() {
  if (!launchedFromTelegram()) return false;
  await loadScript(TELEGRAM_SCRIPT);
  const webApp = window.Telegram?.WebApp;
  if (!webApp?.initData) return false;
  tg = webApp;
  tg.ready();
  tg.expand();
  tg.setHeaderColor?.('#ffffff');
  tg.setBackgroundColor?.('#ffffff');
  tg.BackButton?.onClick(() => { window.location.hash = ''; });
  document.body.classList.add('is-telegram');
  return true;
}

export const isTelegram = () => tg !== null;

/** Show Telegram's native back button while Settings is open. */
export function setBackButton(visible) {
  if (!tg?.BackButton) return;
  if (visible) tg.BackButton.show();
  else tg.BackButton.hide();
}

/* ---------------------------------------------------------------------------
 * Sync
 * ------------------------------------------------------------------------- */

async function api(method, body, { keepalive = false } = {}) {
  const res = await fetch('api/state', {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `tma ${tg.initData}` },
    body: body ? JSON.stringify(body) : undefined,
    keepalive,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Sync failed (${res.status})`);
  return json;
}

/** Write server data into LocalStorage directly (does not trigger an upload). */
function applyData(data) {
  for (const key of SYNC_KEYS) {
    const value = data?.[key];
    if (value === null || value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  }
}

function collectData() {
  const data = {};
  for (const key of SYNC_KEYS) {
    try {
      const raw = localStorage.getItem(key);
      data[key] = raw === null ? null : JSON.parse(raw);
    } catch {
      data[key] = null;
    }
  }
  return data;
}

const timezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Serialize all network work so uploads/downloads never overlap. */
function enqueue(task) {
  queue = queue.then(task).catch((error) => {
    console.warn('[Water Tracking] Telegram sync:', error);
    onSyncError(error);
  });
  return queue;
}

async function upload({ keepalive = false } = {}) {
  dirty = false;
  let res;
  try {
    res = await api('PUT', { baseVersion: version, timezone: timezone(), data: collectData() }, { keepalive });
  } catch (error) {
    dirty = true; // keep the change; retried on the next heartbeat/focus
    throw error;
  }
  version = res.version;
  if (res.merged && res.data) {
    applyData(res.data);
    onRemoteChange();
  }
}

/**
 * Before the app starts: download the user's data (or upload the local data
 * for a brand-new user). Errors are reported but never block the app.
 */
export async function loadInitialState() {
  try {
    const res = await api('GET');
    if (res.exists) {
      applyData(res.data);
      version = res.version;
    } else {
      await upload();
    }
    return true;
  } catch (error) {
    console.warn('[Water Tracking] Could not load data from the bot server.', error);
    dirty = true; // upload later
    return false;
  }
}

/** Start uploading local changes and listening for server changes. */
export function startSync({ onRemote, onError }) {
  onRemoteChange = onRemote;
  onSyncError = onError;
  onStorageWrite((key) => {
    if (!SYNC_KEYS.includes(key)) return;
    dirty = true;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => { pushTimer = null; enqueue(upload); }, PUSH_DELAY_MS);
  });
  // Flush pending changes when Telegram hides/closes the app.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && dirty) {
      clearTimeout(pushTimer);
      pushTimer = null;
      enqueue(() => upload({ keepalive: true }));
    }
  });
}

/** Pick up drinks recorded from bot messages. Called on focus and on the heartbeat. */
export function refresh() {
  if (!tg) return;
  if (dirty || pushTimer) {
    if (!pushTimer) enqueue(upload); // retry an earlier failed upload
    return;
  }
  enqueue(async () => {
    const res = await api('GET');
    if (res.exists && res.version !== version) {
      version = res.version;
      applyData(res.data);
      onRemoteChange();
    }
  });
}
