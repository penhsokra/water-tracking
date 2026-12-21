/**
 * app.js
 * Entry point: creates the models, wires the views, runs the single
 * heartbeat timer (reminders + midnight reset) and keeps tabs in sync.
 */

import { isAppStorageKey, isStorageAvailable, onStorageError } from './storage.js';
import { WaterTracker, createTrackerView } from './water-tracker.js';
import { DrinkingSchedule, createScheduleView, generateIntervalSchedule } from './drinking-schedule.js';
import { HistoryManager, createHistoryView } from './history.js';
import {
  ReminderService, SoundPlayer, browserNotifications, createReminderView,
} from './reminder.js';
import {
  el, formatDuration, formatLongDate, formatShortDate, formatTime12, icon, replaceChildren,
} from './utils.js';
import * as telegram from './telegram.js';

/** How often the heartbeat runs. Reminders have a grace window, so 20 s is plenty. */
const HEARTBEAT_MS = 20_000;
const TOAST_MS = 3500;
const TOAST_WITH_ACTION_MS = 6000;

/** getElementById that fails loudly if the HTML and JS ever drift apart. */
function $(id) {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Water Tracking: element #${id} is missing from index.html`);
  return node;
}

/* ---------------------------------------------------------------------------
 * Toast (single, replaceable, announced to screen readers)
 * ------------------------------------------------------------------------- */

let toastTimer = null;
function toast(message, { type = 'info', action = null } = {}) {
  const region = $('toast-region');
  const iconName = { success: 'check', error: 'alert', info: 'info' }[type] ?? 'info';
  const node = el('div', { class: `toast toast-${type}`, role: type === 'error' ? 'alert' : 'status' },
    icon(iconName, 'icon toast-icon'),
    el('span', { class: 'toast-message' }, message),
    action
      ? el('button', {
        type: 'button', class: 'toast-action',
        onclick: () => { action.onClick(); hideToast(); },
      }, action.label)
      : null,
    el('button', {
      type: 'button', class: 'toast-close', 'aria-label': 'Dismiss message', onclick: hideToast,
    }, icon('close')));
  replaceChildren(region, node);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, action ? TOAST_WITH_ACTION_MS : TOAST_MS);
}

function hideToast() {
  clearTimeout(toastTimer);
  const node = $('toast-region').firstElementChild;
  if (!node) return;
  node.classList.add('is-leaving');
  setTimeout(() => node.remove(), 200);
}

/* ---------------------------------------------------------------------------
 * Bootstrap
 * ------------------------------------------------------------------------- */

async function init() {
  // Inside Telegram: load the user's data from the bot server before anything reads it.
  const inTelegram = await telegram.initTelegram().catch((error) => {
    console.warn(error);
    return false;
  });
  const loadedFromServer = inTelegram ? await telegram.loadInitialState() : true;

  let lastStorageErrorAt = 0;
  onStorageError(() => {
    if (Date.now() - lastStorageErrorAt < 10_000) return; // don't spam
    lastStorageErrorAt = Date.now();
    toast('Could not save your data. Storage may be full or disabled in this browser.', { type: 'error' });
  });
  $('storage-warning').hidden = isStorageAvailable();

  // Models
  const tracker = new WaterTracker();
  tracker.pruneOldEntries();
  const schedule = new DrinkingSchedule(tracker);
  const history = new HistoryManager(tracker, schedule);
  history.backfillFromEntries();
  history.recordToday();
  const sound = new SoundPlayer();
  const reminders = new ReminderService({ tracker, schedule, sound, notifier: browserNotifications });

  /**
   * Keep Today's schedule in line with the chosen mode:
   * 'interval' -> generate it from start/end/interval and the daily goal;
   * 'schedule' -> the user's own list (restored if a generated one was active).
   */
  function syncScheduleWithSettings() {
    const s = reminders.settings;
    if (s.mode === 'interval') {
      schedule.useGenerated(generateIntervalSchedule({ ...s, goalMl: tracker.goalMl }));
    } else {
      schedule.restoreCustom();
    }
  }
  syncScheduleWithSettings();
  history.recordToday();

  const describeGenerated = () => {
    const s = reminders.settings;
    return `Generated: every ${formatDuration(s.intervalMinutes)} from ${formatTime12(s.startTime)} to ${formatTime12(s.endTime)}.`;
  };

  // Views
  const deps = {
    tracker, schedule, history, toast, $, describeGenerated,
  };
  const trackerView = createTrackerView(deps);
  const scheduleView = createScheduleView(deps);
  const historyView = createHistoryView(deps);
  const reminderView = createReminderView({
    ...deps, service: reminders, sound, notifier: browserNotifications, telegramMode: inTelegram,
  });

  let currentDay = tracker.todayKey();

  function renderHeader() {
    const now = tracker.now();
    const time = $('today-date');
    replaceChildren(time,
      el('span', { class: 'date-long' }, formatLongDate(now)),
      el('span', { class: 'date-short' }, formatShortDate(currentDay)));
    time.dateTime = currentDay;
  }

  function renderAll() {
    renderHeader();
    trackerView.render();
    scheduleView.render();
    reminderView.render();
    historyView.render();
  }

  // Any data change -> refresh today's summary and the UI.
  const onDataChange = () => {
    history.recordToday();
    renderAll();
  };
  tracker.addEventListener('change', onDataChange);
  schedule.addEventListener('change', onDataChange);
  // Goal changes re-split a generated schedule; settings changes regenerate it.
  tracker.addEventListener('change', (event) => {
    if (event.detail.action === 'goal') syncScheduleWithSettings();
  });
  reminders.addEventListener('settings', () => {
    syncScheduleWithSettings();
    renderAll();
  });

  /* ---- Heartbeat: the ONLY timer in the app ----------------------------- */
  let heartbeatId = null;

  function heartbeat() {
    const today = tracker.todayKey();
    if (today !== currentDay) {
      // New local day: yesterday's summary is already stored; the checklist is
      // derived from today's (empty) entries, so it resets by itself.
      currentDay = today;
      history.recordToday();
      renderAll();
      toast('Good morning! A new day has started — your checklist has been reset.', { type: 'info' });
    }
    // In Telegram the bot server sends reminders (even when the app is closed);
    // the page only picks up drinks recorded from those messages.
    if (inTelegram) telegram.refresh();
    else reminders.check();
    scheduleView.render(); // refresh "Due now" / "Upcoming" badges
    reminderView.render(); // refresh "Next reminder at …"
  }

  function startHeartbeat() {
    if (heartbeatId !== null) return; // never run two timers
    heartbeatId = setInterval(heartbeat, HEARTBEAT_MS);
  }

  // Background tabs are throttled; catch up immediately when the user returns.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') heartbeat();
  });

  // Browsers require a user gesture before audio can play.
  const unlockAudio = () => { if (!sound.isUnlocked) sound.unlock(); };
  document.addEventListener('pointerdown', unlockAudio, { passive: true });
  document.addEventListener('keydown', unlockAudio);

  /** Re-read everything from LocalStorage (another tab or the bot server changed it). */
  function reloadAll() {
    tracker.reload();
    schedule.reload();
    history.reload();
    reminders.reload();
    history.recordToday();
    renderAll();
  }

  // Keep several open tabs consistent.
  window.addEventListener('storage', (event) => {
    if (isAppStorageKey(event.key)) reloadAll();
  });

  if (inTelegram) {
    let lastSyncErrorAt = 0;
    telegram.startSync({
      onRemote: reloadAll,
      onError: () => {
        if (Date.now() - lastSyncErrorAt < 60_000) return;
        lastSyncErrorAt = Date.now();
        toast('Could not sync with the Water Tracking bot. Your changes are kept and will sync automatically.', { type: 'error' });
      },
    });
    if (!loadedFromServer) {
      toast('Offline: showing data saved on this device. It will sync when the connection is back.', { type: 'info' });
    }
  }

  /* ---- Tabs: Today's schedule | History (WAI-ARIA tabs pattern) ---------- */
  const tabs = [...document.querySelectorAll('[role="tab"]')];
  function selectTab(tab, { focus = false } = {}) {
    for (const t of tabs) {
      const selected = t === tab;
      t.setAttribute('aria-selected', String(selected));
      t.tabIndex = selected ? 0 : -1;
      $(t.getAttribute('aria-controls')).hidden = !selected;
    }
    if (focus) tab.focus();
  }
  for (const tab of tabs) {
    tab.addEventListener('click', () => selectTab(tab));
    tab.addEventListener('keydown', (event) => {
      const i = tabs.indexOf(tab);
      const target = {
        ArrowRight: tabs[(i + 1) % tabs.length],
        ArrowLeft: tabs[(i - 1 + tabs.length) % tabs.length],
        Home: tabs[0],
        End: tabs[tabs.length - 1],
      }[event.key];
      if (!target) return;
      event.preventDefault();
      selectTab(target, { focus: true });
    });
  }

  /* ---- Views: home (#) and settings (#settings) ------------------------ */
  function applyRoute({ moveFocus = true } = {}) {
    const view = window.location.hash === '#settings' ? 'settings' : 'home';
    for (const node of document.querySelectorAll('[data-view]')) node.hidden = node.dataset.view !== view;
    const nav = $('nav-settings');
    const inSettings = view === 'settings';
    nav.href = inSettings ? '#' : '#settings';
    nav.setAttribute('aria-label', inSettings ? 'Close settings' : 'Settings');
    nav.title = inSettings ? 'Close settings' : 'Settings';
    telegram.setBackButton(inSettings);
    if (inSettings) nav.setAttribute('aria-current', 'page');
    else nav.removeAttribute('aria-current');
    window.scrollTo(0, 0);
    if (moveFocus && inSettings) $('settings-heading').focus();
  }
  window.addEventListener('hashchange', () => applyRoute());
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && window.location.hash === '#settings' && !document.querySelector('dialog[open]')) {
      window.location.hash = '';
    }
  });

  applyRoute({ moveFocus: false });
  renderAll();
  heartbeat();
  startHeartbeat();

  // Handy for debugging in the browser console.
  window.myWater = Object.freeze({ tracker, schedule, history, reminders });
}

init().catch((error) => {
  console.error(error);
  const fallback = document.getElementById('fatal-error');
  if (fallback) {
    fallback.hidden = false;
    fallback.querySelector('[data-error-detail]').textContent = error.message;
  }
});
