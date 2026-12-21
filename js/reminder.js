/**
 * reminder.js
 * Reminders via the Web Notification API and sound via the Web Audio API.
 *
 * HONEST LIMITATIONS (also shown in the UI):
 * Reminders are driven by a timer in this page. They only fire while the page
 * is open. If the tab/browser is closed or the device sleeps, nothing fires;
 * background tabs may also be delayed by the browser. There is no service
 * worker or push server, so this app does NOT provide background push.
 *
 * Duplicate protection:
 *   - every reminder has a stable key (schedule item + time, or interval slot);
 *     fired keys are stored per day in LocalStorage, so a refresh or a second
 *     tab will not repeat it;
 *   - notifications use a shared `tag`, so the OS replaces rather than stacks;
 *   - the app runs exactly one heartbeat timer (see app.js).
 */

import { storage, INTERVAL_OPTIONS } from './storage.js';
import {
  formatDuration, formatMl, formatTime12, minutesOfDay, timeToMinutes, TIME_RE,
} from './utils.js';

/** A reminder is still delivered up to this many minutes late (e.g. tab was throttled). */
export const GRACE_MINUTES = 10;
const NOTIFICATION_TAG = 'mywater-reminder';

/* ---------------------------------------------------------------------------
 * Pure scheduling logic (unit-tested)
 * ------------------------------------------------------------------------- */

/** Validate a partial update on top of the current settings. */
export function validateReminderSettings(partial, current) {
  const next = { ...current, ...partial };
  if (!TIME_RE.test(next.startTime) || !TIME_RE.test(next.endTime)) {
    return { ok: false, error: 'Choose valid start and end times.' };
  }
  if (timeToMinutes(next.startTime) >= timeToMinutes(next.endTime)) {
    return { ok: false, error: 'End time must be later than start time.' };
  }
  const interval = Number(next.intervalMinutes);
  if (!INTERVAL_OPTIONS.includes(interval)) return { ok: false, error: 'Choose a valid interval.' };
  if (next.mode !== 'schedule' && next.mode !== 'interval') return { ok: false, error: 'Choose a reminder type.' };
  return {
    ok: true,
    value: {
      enabled: Boolean(next.enabled),
      soundEnabled: Boolean(next.soundEnabled),
      notificationEnabled: Boolean(next.notificationEnabled),
      mode: next.mode,
      startTime: next.startTime,
      endTime: next.endTime,
      intervalMinutes: interval,
    },
  };
}

/**
 * Decide whether a reminder is due right now.
 *
 * Reminders always follow the items in Today's schedule. In 'interval' mode
 * that schedule is generated from start/end/interval (see
 * generateIntervalSchedule), so reminders and the checklist always match.
 * Completed and paused items are skipped, and nothing is sent once the
 * daily goal is reached.
 *
 * @param {object} p
 * @param {Date} p.now
 * @param {object} p.settings          ReminderSettings
 * @param {Array}  p.scheduleStatus    DrinkingSchedule#getStatusList()
 * @param {object} p.progress          computeProgress() result for today
 * @param {Set<string>} p.firedKeys    keys already delivered today
 * @returns {null | { key, kind, title, body, itemId }}
 */
export function findDueReminder({ now, settings, scheduleStatus, progress, firedKeys }) {
  if (!settings.enabled || progress.goalReached) return null;
  const nowMin = minutesOfDay(now);
  const due = scheduleStatus
    .filter((item) => {
      const t = timeToMinutes(item.time);
      return item.enabled && !item.completed // skip completed / paused items
        && t <= nowMin && nowMin - t <= GRACE_MINUTES
        && !firedKeys.has(scheduleKey(item));
    })
    .at(-1); // most recent one if several are pending
  if (!due) return null;
  return {
    key: scheduleKey(due),
    kind: 'schedule',
    itemId: due.id,
    title: `Time to drink ${formatMl(due.amountMl)}`,
    body: `${formatTime12(due.time)}${due.description ? ` · ${due.description}` : ''}. ${remainingText(progress)}`,
  };
}

/** When will the next reminder happen today? Returns "HH:MM" or null. */
export function findNextReminderTime({ now, settings, scheduleStatus, progress }) {
  if (!settings.enabled || progress.goalReached) return null;
  const nowMin = minutesOfDay(now);
  const next = scheduleStatus.find((item) => (
    item.enabled && !item.completed && timeToMinutes(item.time) > nowMin));
  return next ? next.time : null;
}

const scheduleKey = (item) => `s|${item.id}|${item.time}`;
const remainingText = (progress) => (progress.goalReached
  ? 'Daily goal reached — keep it up!'
  : `${formatMl(progress.remainingMl)} left to reach today’s goal.`);

/* ---------------------------------------------------------------------------
 * Sound (Web Audio API)
 * ------------------------------------------------------------------------- */

export class SoundPlayer {
  #ctx = null;

  static isSupported() {
    return typeof window !== 'undefined' && Boolean(window.AudioContext || window.webkitAudioContext);
  }

  #context() {
    if (!this.#ctx && SoundPlayer.isSupported()) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.#ctx = new AudioCtx();
    }
    return this.#ctx;
  }

  /**
   * Browsers only allow audio after a user gesture. Call this from any
   * click/tap so later (timer-triggered) reminders can play sound.
   */
  unlock() {
    try {
      const ctx = this.#context();
      if (ctx?.state === 'suspended') ctx.resume().catch(() => {});
    } catch (error) {
      console.warn('[Water Tracking] Audio unavailable.', error);
    }
  }

  get isUnlocked() { return this.#ctx?.state === 'running'; }

  /** Play a short two-drop chime. Resolves to true if sound actually played. */
  async play() {
    try {
      const ctx = this.#context();
      if (!ctx) return false;
      if (ctx.state === 'suspended') {
        // resume() can stay pending forever without a user gesture, so don't wait long.
        await Promise.race([ctx.resume(), new Promise((resolve) => { setTimeout(resolve, 300); })]);
      }
      if (ctx.state !== 'running') return false;
      const t = ctx.currentTime + 0.02;
      playDrop(ctx, t, 760, 1320);
      playDrop(ctx, t + 0.22, 980, 1680);
      playDrop(ctx, t + 0.44, 1180, 2000);
      return true;
    } catch (error) {
      console.warn('[Water Tracking] Could not play sound.', error);
      return false;
    }
  }
}

function playDrop(ctx, t, fromHz, toHz) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(fromHz, t);
  osc.frequency.exponentialRampToValueAtTime(toHz, t + 0.08);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(0.3, t + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.32);
  osc.connect(gain).connect(ctx.destination);
  osc.start(t);
  osc.stop(t + 0.36);
}

/* ---------------------------------------------------------------------------
 * Browser notifications (Notification API)
 * ------------------------------------------------------------------------- */

export const browserNotifications = {
  isSupported: () => typeof window !== 'undefined' && 'Notification' in window,

  /** 'unsupported' | 'insecure' | 'default' | 'granted' | 'denied' */
  getPermission() {
    if (!this.isSupported()) return 'unsupported';
    if (window.isSecureContext === false) return 'insecure';
    return Notification.permission;
  },

  /** Must be called from a user gesture (click/change). */
  async request() {
    if (!this.isSupported()) return 'unsupported';
    try {
      // Older Safari only supports the callback form.
      return await new Promise((resolve) => {
        const maybePromise = Notification.requestPermission(resolve);
        if (maybePromise?.then) maybePromise.then(resolve, () => resolve(Notification.permission));
      });
    } catch (error) {
      console.warn('[Water Tracking] Notification permission request failed.', error);
      return Notification.permission;
    }
  },

  /** Show a notification. Returns false if it could not be shown. */
  show(title, body) {
    if (this.getPermission() !== 'granted') return false;
    try {
      const notification = new Notification(title, {
        body, tag: NOTIFICATION_TAG, icon: 'assets/icons/icon-192.png', silent: true,
      });
      notification.onclick = () => {
        window.focus();
        notification.close();
      };
      return true;
    } catch (error) {
      // e.g. Chrome on Android only allows notifications from a service worker.
      console.warn('[Water Tracking] Notification could not be shown.', error);
      return false;
    }
  },
};

/* ---------------------------------------------------------------------------
 * Reminder service
 * ------------------------------------------------------------------------- */

export class ReminderService extends EventTarget {
  #settings;
  #tracker;
  #schedule;
  #sound;
  #notifier;

  constructor({ tracker, schedule, sound, notifier = browserNotifications }) {
    super();
    this.#tracker = tracker;
    this.#schedule = schedule;
    this.#sound = sound;
    this.#notifier = notifier;
    this.reload();
  }

  reload() { this.#settings = storage.loadReminders(); }

  get settings() { return { ...this.#settings }; }

  update(partial) {
    const result = validateReminderSettings(partial, this.#settings);
    if (!result.ok) return result;
    this.#settings = result.value;
    const saved = storage.saveReminders(this.#settings);
    this.dispatchEvent(new CustomEvent('settings'));
    return { ok: true, value: this.settings, saved };
  }

  #context(now) {
    return {
      now,
      settings: this.#settings,
      scheduleStatus: this.#schedule.getStatusList(now),
      progress: this.#tracker.getProgress(),
    };
  }

  nextReminderTime(now = this.#tracker.now()) {
    return findNextReminderTime(this.#context(now));
  }

  /** Called by the app heartbeat. Delivers at most one reminder per call. */
  check(now = this.#tracker.now()) {
    const today = this.#tracker.todayKey();
    // Re-read the log every time so other open tabs' reminders count as delivered.
    const log = storage.loadReminderLog();
    const firedKeys = new Set(log.date === today ? log.keys : []);
    const reminder = findDueReminder({ ...this.#context(now), firedKeys });
    if (!reminder) return null;

    storage.saveReminderLog({ date: today, keys: [...firedKeys, reminder.key] });
    this.#deliver(reminder);
    return reminder;
  }

  async #deliver(reminder) {
    const notified = this.#settings.notificationEnabled
      ? this.#notifier.show(reminder.title, reminder.body) : false;
    const played = this.#settings.soundEnabled ? await this.#sound.play() : false;
    this.dispatchEvent(new CustomEvent('reminder', { detail: { reminder, notified, played } }));
  }

  testSound() { return this.#sound.play(); }

  testNotification() {
    return this.#notifier.show('Water Tracking test', 'Notifications are working. Stay hydrated!');
  }
}

/* ===========================================================================
 * View: settings form + in-page reminder banner
 * ========================================================================= */

const PERMISSION_TEXT = {
  granted: ['Allowed', 'ok'],
  default: ['Not requested yet', 'warn'],
  denied: ['Blocked by browser', 'error'],
  unsupported: ['Not supported in this browser', 'error'],
  insecure: ['Needs HTTPS or localhost', 'error'],
};

/**
 * @param {{ service: ReminderService, sound: SoundPlayer, notifier: object,
 *           tracker: object, schedule: object, toast: Function, $: Function }} deps
 */
export function createReminderView({
  service, sound, notifier, tracker, schedule, toast, $, telegramMode = false,
}) {
  const form = $('reminder-form');
  const inputs = {
    enabled: $('rem-enabled'),
    soundEnabled: $('rem-sound'),
    notificationEnabled: $('rem-notify'),
    startTime: $('rem-start'),
    endTime: $('rem-end'),
    intervalMinutes: $('rem-interval'),
  };
  const modeInputs = form.querySelectorAll('input[name="rem-mode"]');
  const errorEl = $('rem-error');
  const savedEl = $('rem-saved');
  let savedTimer = null;

  // Interval options come from one list shared with storage validation.
  inputs.intervalMinutes.replaceChildren(...INTERVAL_OPTIONS.map((m) => {
    const option = document.createElement('option');
    option.value = String(m);
    option.textContent = formatDuration(m);
    return option;
  }));

  function readForm() {
    return {
      enabled: inputs.enabled.checked,
      soundEnabled: inputs.soundEnabled.checked,
      notificationEnabled: inputs.notificationEnabled.checked,
      startTime: inputs.startTime.value,
      endTime: inputs.endTime.value,
      intervalMinutes: Number(inputs.intervalMinutes.value),
      mode: [...modeInputs].find((r) => r.checked)?.value ?? 'schedule',
    };
  }

  form.addEventListener('submit', (event) => event.preventDefault());
  form.addEventListener('change', async (event) => {
    const before = service.settings;
    const result = service.update(readForm());
    errorEl.textContent = result.ok ? '' : result.error;
    errorEl.hidden = result.ok;
    if (!result.ok) return;
    flashSaved();

    const after = result.value;
    const turnedOn = (after.enabled && !before.enabled)
      || (after.notificationEnabled && !before.notificationEnabled && event.target === inputs.notificationEnabled);
    // The change event is a user gesture: the right moment to ask for permission / unlock audio.
    if (after.enabled && !before.enabled && telegramMode) {
      toast('Reminders on: the bot will message you in Telegram, even when the app is closed.', { type: 'success' });
      return;
    }
    if (after.enabled && after.soundEnabled) sound.unlock();
    if (!telegramMode && turnedOn && after.enabled && after.notificationEnabled && notifier.getPermission() === 'default') {
      await requestPermission();
    }
    if (after.enabled && !before.enabled) toast('Reminders are on while this page is open.', { type: 'success' });
    if (!after.enabled && before.enabled) toast('Reminders turned off.', { type: 'info' });
  });

  function flashSaved() {
    savedEl.hidden = false;
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => { savedEl.hidden = true; }, 1600);
  }

  async function requestPermission() {
    const result = await notifier.request();
    if (result === 'granted') toast('Notifications allowed.', { type: 'success' });
    else if (result === 'denied') toast('Notifications were blocked. You can change this in your browser’s site settings.', { type: 'error' });
    render();
    return result;
  }

  $('notify-request-btn').addEventListener('click', requestPermission);

  $('rem-test-sound').addEventListener('click', async () => {
    sound.unlock();
    const played = await service.testSound();
    if (!played) toast('Sound could not play. Check that your device is not muted.', { type: 'error' });
  });

  $('rem-test-notify').addEventListener('click', async () => {
    let permission = notifier.getPermission();
    if (permission === 'default') permission = await requestPermission();
    if (permission !== 'granted') {
      toast(permissionHelp(permission) || 'Notifications are not allowed.', { type: 'error' });
      return;
    }
    if (!service.testNotification()) {
      toast('This browser refused to show a page notification (common on Android). In-page alerts and sound still work.', { type: 'error' });
    } else {
      toast('Test notification sent.', { type: 'success' });
    }
  });

  /* ---- Banner ------------------------------------------------------------ */
  const banner = $('reminder-banner');
  const bannerTitle = $('reminder-banner-title');
  const bannerBody = $('reminder-banner-body');
  const bannerAction = $('reminder-banner-action');
  let bannerReminder = null;

  service.addEventListener('reminder', (event) => {
    const { reminder } = event.detail;
    bannerReminder = reminder;
    bannerTitle.textContent = reminder.title;
    bannerBody.textContent = reminder.body;
    bannerAction.textContent = reminder.kind === 'schedule' ? 'Mark as done' : 'Log 250 ml';
    banner.hidden = false;
    document.title = `💧 ${reminder.title} · Water Tracking`;
  });

  function hideBanner() {
    banner.hidden = true;
    bannerReminder = null;
    document.title = 'Water Tracking – Daily Water Reminder';
  }

  bannerAction.addEventListener('click', () => {
    if (!bannerReminder) return;
    if (bannerReminder.kind === 'schedule') {
      const result = schedule.complete(bannerReminder.itemId);
      if (result.added) toast(`Recorded ${formatMl(result.entry.amountMl)}.`, { type: 'success' });
    } else {
      const { entry } = tracker.addEntry(250, { source: 'quick_add' });
      toast(`Recorded ${formatMl(entry.amountMl)}.`, { type: 'success' });
    }
    hideBanner();
  });
  $('reminder-banner-dismiss').addEventListener('click', hideBanner);

  /* ---- Render ------------------------------------------------------------ */
  function permissionHelp(permission) {
    switch (permission) {
      case 'denied': return 'Notifications are blocked. Click the lock/site icon in the address bar to allow them, then reload.';
      case 'unsupported': return 'This browser does not support web notifications. Sound and in-page alerts still work.';
      case 'insecure': return 'Notifications need HTTPS or http://localhost. Open the app through a local server.';
      default: return '';
    }
  }

  /** Explain where Today's schedule comes from, so it always matches what the user expects. */
  function modeHint(s) {
    const items = schedule.items.filter((i) => i.enabled);
    if (s.mode === 'interval') {
      const total = items.reduce((sum, i) => sum + i.amountMl, 0);
      return `Today's schedule is generated: ${items.length} drinks, every ${formatDuration(s.intervalMinutes)} `
        + `from ${formatTime12(s.startTime)} to ${formatTime12(s.endTime)}, ${formatMl(total)} in total. `
        + 'Choose “My schedule” to go back to your own list.';
    }
    if (!items.length) return 'Your schedule has no active drinks yet. Add some on the home screen.';
    const times = items.map((i) => formatTime12(i.time));
    const shown = times.length > 8 ? `${times.slice(0, 8).join(', ')} and ${times.length - 8} more` : times.join(', ');
    return `Your own list: ${shown}. Edit it in Today's schedule on the home screen.`;
  }

  function render() {
    const s = service.settings;
    // Don't overwrite a field the user is currently editing.
    for (const [key, input] of Object.entries(inputs)) {
      if (document.activeElement === input && input.type !== 'checkbox') continue;
      if (input.type === 'checkbox') input.checked = s[key];
      else input.value = String(s[key]);
    }
    for (const radio of modeInputs) radio.checked = radio.value === s.mode;
    $('rem-interval-fields').hidden = s.mode !== 'interval';
    $('rem-mode-hint').textContent = modeHint(s);
    form.classList.toggle('is-disabled', !s.enabled);

    const permission = notifier.getPermission();
    const [label, tone] = PERMISSION_TEXT[permission] ?? [permission, 'warn'];
    const chip = $('notify-status');
    chip.textContent = label;
    chip.className = `status-chip status-${tone}`;
    $('notify-request-btn').hidden = permission !== 'default';
    const help = permissionHelp(permission);
    $('notify-help').textContent = help;
    $('notify-help').hidden = !help;

    const next = service.nextReminderTime();
    $('rem-next').textContent = !s.enabled
      ? 'Reminders are off.'
      : next ? `Next reminder at ${formatTime12(next)}.` : 'No more reminders today.';

    // Compact status on the home screen (links to Settings).
    $('home-reminder-status').classList.toggle('is-on', s.enabled);
    $('home-reminder-text').textContent = !s.enabled
      ? 'Reminders off · turn on'
      : next ? `Next reminder ${formatTime12(next)}` : 'Reminders on · none left today';

    // Hide a schedule banner once that drink was recorded some other way.
    if (bannerReminder?.kind === 'schedule' && schedule.isCompleted(bannerReminder.itemId)) hideBanner();
  }

  return { render };
}
