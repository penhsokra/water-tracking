/**
 * water-tracker.js
 * The single source of truth for "how much water was drunk".
 *
 * Every drink — quick add, custom amount or a completed schedule item — is
 * ONE WaterEntry in one list. Totals are always computed from that list, so
 * nothing can be counted twice. A schedule item can have at most one entry
 * per day (enforced here and again when data is loaded).
 *
 * Also contains the views for: daily progress, quick add, custom amount
 * dialog and daily goal settings.
 */

import { storage, ENTRY_LIMITS, GOAL_LIMITS, DEFAULT_GOAL_ML } from './storage.js';
import {
  addDays, createId, formatMl, parseIntInRange, toDateKey,
} from './utils.js';

export const QUICK_AMOUNTS = Object.freeze([250, 500]);
/** Detailed entries older than this are pruned; daily summaries in history are kept forever. */
export const ENTRY_RETENTION_DAYS = 180;

export const sumMl = (entries) => entries.reduce((total, e) => total + e.amountMl, 0);

/** Pure progress calculation used by the UI, history and tests. */
export function computeProgress(totalMl, goalMl) {
  const safeGoal = goalMl > 0 ? goalMl : DEFAULT_GOAL_ML;
  return {
    totalMl,
    goalMl: safeGoal,
    remainingMl: Math.max(safeGoal - totalMl, 0),
    percent: Math.round((totalMl / safeGoal) * 100),
    fraction: Math.min(totalMl / safeGoal, 1),
    goalReached: totalMl >= safeGoal,
  };
}

export class WaterTracker extends EventTarget {
  #entries = [];
  #goalMl = DEFAULT_GOAL_ML;
  #clock;

  /** @param {{ clock?: () => Date }} [options] clock is injectable for tests. */
  constructor({ clock = () => new Date() } = {}) {
    super();
    this.#clock = clock;
    this.reload();
  }

  /** Re-read from storage (startup and multi-tab sync). */
  reload() {
    this.#entries = storage.loadEntries();
    this.#goalMl = storage.loadGoal().targetMl;
  }

  now() { return this.#clock(); }
  todayKey() { return toDateKey(this.#clock()); }
  get goalMl() { return this.#goalMl; }

  getEntriesForDate(dateKey) {
    return this.#entries
      .filter((e) => e.date === dateKey)
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }

  getTodayEntries() { return this.getEntriesForDate(this.todayKey()); }

  /** All local days that have at least one entry. */
  getDatesWithEntries() { return [...new Set(this.#entries.map((e) => e.date))]; }

  getProgress(dateKey = this.todayKey(), goalMl = this.#goalMl) {
    return computeProgress(sumMl(this.getEntriesForDate(dateKey)), goalMl);
  }

  findScheduleEntry(scheduleItemId, dateKey = this.todayKey()) {
    return this.#entries.find((e) => e.date === dateKey && e.scheduleItemId === scheduleItemId) ?? null;
  }

  /**
   * Record a drink.
   * @returns {{ added: boolean, entry: object, goalJustReached: boolean }}
   *   added=false means the schedule item was already completed today (no double count).
   */
  addEntry(amountMl, { source = 'quick_add', scheduleItemId = null } = {}) {
    const amount = parseIntInRange(amountMl, ENTRY_LIMITS.min, ENTRY_LIMITS.max);
    if (amount === null) {
      throw new RangeError(`Amount must be a whole number between ${ENTRY_LIMITS.min} and ${ENTRY_LIMITS.max} ml.`);
    }
    if (scheduleItemId) {
      const existing = this.findScheduleEntry(scheduleItemId);
      if (existing) return { added: false, entry: existing, goalJustReached: false };
    }
    const before = this.getProgress();
    const now = this.#clock();
    const entry = {
      id: createId('entry'),
      amountMl: amount,
      timestamp: now.toISOString(),
      date: toDateKey(now),
      source: scheduleItemId ? 'schedule' : source,
      scheduleItemId: scheduleItemId || null,
    };
    this.#entries.push(entry);
    this.#persist();
    const after = this.getProgress();
    this.#emit('add', entry);
    return { added: true, entry, goalJustReached: !before.goalReached && after.goalReached };
  }

  /** Remove one entry (undo / delete from today's log). Returns the removed entry or null. */
  removeEntry(id) {
    const index = this.#entries.findIndex((e) => e.id === id);
    if (index === -1) return null;
    const [removed] = this.#entries.splice(index, 1);
    this.#persist();
    this.#emit('remove', removed);
    return removed;
  }

  setGoal(goalMl) {
    const goal = parseIntInRange(goalMl, GOAL_LIMITS.min, GOAL_LIMITS.max);
    if (goal === null) {
      throw new RangeError(`Goal must be between ${formatMl(GOAL_LIMITS.min)} and ${formatMl(GOAL_LIMITS.max)}.`);
    }
    this.#goalMl = goal;
    storage.saveGoal({ targetMl: goal });
    this.#emit('goal', goal);
    return goal;
  }

  /** Drop detailed entries older than the retention window (summaries stay in history). */
  pruneOldEntries(retentionDays = ENTRY_RETENTION_DAYS) {
    const cutoff = addDays(this.todayKey(), -retentionDays);
    const kept = this.#entries.filter((e) => e.date >= cutoff);
    if (kept.length !== this.#entries.length) {
      this.#entries = kept;
      this.#persist();
    }
  }

  #persist() { storage.saveEntries(this.#entries); }

  #emit(action, detail) {
    this.dispatchEvent(new CustomEvent('change', { detail: { action, detail } }));
  }
}

/* ===========================================================================
 * Views: daily progress, quick add, custom amount dialog, goal settings
 * ========================================================================= */

/**
 * Wire up the progress card, quick-add buttons, custom dialog and goal form.
 * @param {{ tracker: WaterTracker, toast: Function, $: (id: string) => HTMLElement }} deps
 */
export function createTrackerView({ tracker, toast, $ }) {
  const ring = $('progress-ring-value');
  const RING_CIRCUMFERENCE = 2 * Math.PI * Number(ring.getAttribute('r'));
  ring.style.strokeDasharray = String(RING_CIRCUMFERENCE);

  /** Shared by quick-add buttons and the custom dialog. */
  function recordDrink(amount, source) {
    try {
      const { entry, goalJustReached } = tracker.addEntry(amount, { source });
      toast(`Added ${formatMl(entry.amountMl)}. Nice!`, {
        type: 'success',
        action: { label: 'Undo', onClick: () => tracker.removeEntry(entry.id) },
      });
      if (goalJustReached) celebrate();
      pulse($('progress-card'));
      return true;
    } catch (error) {
      toast(error.message, { type: 'error' });
      return false;
    }
  }

  function celebrate() {
    setTimeout(() => toast('Daily goal reached! Great job staying hydrated.', { type: 'success' }), 350);
  }

  // Floating add button (phones): opens a small menu of the quick-add choices.
  const fabToggle = $('fab-toggle');
  const fabMenu = $('fab-menu');
  const fabBackdrop = $('fab-backdrop');
  const isFabOpen = () => fabToggle.getAttribute('aria-expanded') === 'true';
  function setFabOpen(open, { focusToggle = false } = {}) {
    fabToggle.setAttribute('aria-expanded', String(open));
    fabToggle.setAttribute('aria-label', open ? 'Close add menu' : 'Add a drink');
    fabMenu.hidden = !open;
    fabBackdrop.hidden = !open;
    $('fab').classList.toggle('is-open', open);
    if (open) fabMenu.querySelector('button')?.focus();
    else if (focusToggle) fabToggle.focus();
  }
  fabToggle.addEventListener('click', () => setFabOpen(!isFabOpen()));
  fabBackdrop.addEventListener('click', () => setFabOpen(false));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && isFabOpen()) setFabOpen(false, { focusToggle: true });
  });
  window.addEventListener('hashchange', () => setFabOpen(false));
  fabMenu.addEventListener('click', (event) => {
    if (event.target.closest('button')) setFabOpen(false);
  });

  // Quick add buttons (card and floating menu)
  for (const button of document.querySelectorAll('[data-quick-amount]')) {
    button.addEventListener('click', () => recordDrink(Number(button.dataset.quickAmount), 'quick_add'));
  }

  // Custom amount dialog
  const dialog = $('custom-dialog');
  const customForm = $('custom-form');
  const customInput = $('custom-amount');
  const customError = $('custom-error');

  for (const button of document.querySelectorAll('[data-custom-add]')) {
    button.addEventListener('click', () => {
      customForm.reset();
      setFieldError(customInput, customError, '');
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
      customInput.focus();
    });
  }
  for (const chip of dialog.querySelectorAll('[data-preset]')) {
    chip.addEventListener('click', () => {
      customInput.value = chip.dataset.preset;
      customInput.focus();
    });
  }
  $('custom-cancel').addEventListener('click', () => dialog.close());
  customForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const amount = parseIntInRange(customInput.value, ENTRY_LIMITS.min, ENTRY_LIMITS.max);
    if (amount === null) {
      setFieldError(customInput, customError,
        `Enter a whole number from ${ENTRY_LIMITS.min} to ${formatMl(ENTRY_LIMITS.max)}.`);
      return;
    }
    if (recordDrink(amount, 'custom')) dialog.close();
  });

  // Goal settings
  const goalForm = $('goal-form');
  const goalInput = $('goal-input');
  const goalError = $('goal-error');
  goalInput.min = String(GOAL_LIMITS.min);
  goalInput.max = String(GOAL_LIMITS.max);

  function saveGoal(value) {
    try {
      const goal = tracker.setGoal(value);
      setFieldError(goalInput, goalError, '');
      toast(`Daily goal saved: ${formatMl(goal)}.`, { type: 'success' });
    } catch (error) {
      setFieldError(goalInput, goalError, error.message);
    }
  }
  goalInput.addEventListener('input', () => setFieldError(goalInput, goalError, ''));
  customInput.addEventListener('input', () => setFieldError(customInput, customError, ''));
  goalForm.addEventListener('submit', (event) => {
    event.preventDefault();
    saveGoal(goalInput.value);
  });
  $('goal-reset-btn').addEventListener('click', () => saveGoal(DEFAULT_GOAL_ML));

  function render() {
    const p = tracker.getProgress();
    ring.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - p.fraction));
    $('progress-card').classList.toggle('is-complete', p.goalReached);
    $('progress-percent').textContent = `${p.percent}%`;
    $('progress-total').textContent = formatMl(p.totalMl);
    $('progress-goal').textContent = formatMl(p.goalMl);
    $('progress-remaining').textContent = formatMl(p.remainingMl);
    $('progress-drinks').textContent = String(tracker.getTodayEntries().length);
    $('progress-status').textContent = p.goalReached
      ? 'Goal reached — well done!'
      : `${formatMl(p.remainingMl)} to go`;
    $('progress-ring').setAttribute('aria-valuenow', String(Math.min(p.percent, 100)));
    $('progress-ring').setAttribute('aria-valuetext',
      `${formatMl(p.totalMl)} of ${formatMl(p.goalMl)}, ${p.percent}% completed`);
    if (document.activeElement !== goalInput) goalInput.value = String(tracker.goalMl);
    $('goal-current').textContent = formatMl(tracker.goalMl);
  }

  return { render };
}

/** Show/clear an inline validation message tied to an input. */
export function setFieldError(input, messageEl, message) {
  messageEl.textContent = message;
  messageEl.hidden = !message;
  input.setAttribute('aria-invalid', message ? 'true' : 'false');
}

/** Brief visual feedback animation. */
export function pulse(node) {
  node.classList.remove('pulse');
  void node.offsetWidth; // restart the animation
  node.classList.add('pulse');
}
