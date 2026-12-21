/**
 * drinking-schedule.js
 * Manages the daily drinking schedule (the checklist template) and its view.
 *
 * The schedule itself stores NO completion state. An item is "completed today"
 * exactly when the WaterTracker holds an entry for today with that item's
 * scheduleItemId. Consequences:
 *   - checking an item creates exactly one water entry; unchecking removes it;
 *   - quick-add and schedule share one data set, so nothing is double counted;
 *   - the checklist resets automatically at local midnight, while past
 *     entries (history) are untouched.
 */

import { storage, createDefaultSchedule, ENTRY_LIMITS } from './storage.js';
import {
  createId, el, formatClock, formatMl, formatTime12, icon, minutesOfDay, minutesToTime,
  parseIntInRange, replaceChildren, TIME_RE, timeToMinutes,
} from './utils.js';

export const DESCRIPTION_MAX = 60;

export const sortSchedule = (items) =>
  [...items].sort((a, b) => timeToMinutes(a.time) - timeToMinutes(b.time));

/**
 * Validate user input for a schedule item.
 * @returns {{ ok: true, value: object } | { ok: false, error: string, field: string }}
 */
export function validateScheduleInput(input, existingItems = [], ignoreId = null) {
  const time = String(input.time ?? '').trim();
  if (!TIME_RE.test(time)) return { ok: false, field: 'time', error: 'Choose a valid time.' };
  if (existingItems.some((item) => item.time === time && item.id !== ignoreId)) {
    return { ok: false, field: 'time', error: `Another drink is already scheduled at ${formatTime12(time)}.` };
  }
  const amountMl = parseIntInRange(input.amountMl, ENTRY_LIMITS.min, ENTRY_LIMITS.max);
  if (amountMl === null) {
    return { ok: false, field: 'amount', error: `Amount must be ${ENTRY_LIMITS.min}–${ENTRY_LIMITS.max} ml.` };
  }
  const description = String(input.description ?? '').trim();
  if (description.length > DESCRIPTION_MAX) {
    return { ok: false, field: 'description', error: `Keep the note under ${DESCRIPTION_MAX} characters.` };
  }
  return { ok: true, value: { time, amountMl, description, enabled: input.enabled !== false } };
}

const AMOUNT_STEP = 10;
const partOfDay = (minutes) => {
  if (minutes < 12 * 60) return 'Morning';
  if (minutes < 14 * 60) return 'Midday';
  if (minutes < 17 * 60) return 'Afternoon';
  return 'Evening';
};

/**
 * Build a schedule from "every N minutes between start and end".
 * The daily goal is split evenly (in 10 ml steps) so the items add up to it exactly.
 * Ids are derived from the time, so regenerating with the same times keeps
 * today's checked items linked to their water entries.
 */
export function generateIntervalSchedule({ startTime, endTime, intervalMinutes, goalMl }) {
  const start = timeToMinutes(startTime);
  const end = timeToMinutes(endTime);
  if (start === null || end === null || end < start || !(intervalMinutes > 0)) return [];
  const minutes = [];
  for (let m = start; m <= end; m += intervalMinutes) minutes.push(m);

  const count = minutes.length;
  const base = Math.max(AMOUNT_STEP, Math.floor(goalMl / count / AMOUNT_STEP) * AMOUNT_STEP);
  const extraSteps = Math.max(0, Math.floor((goalMl - base * count) / AMOUNT_STEP));
  const amounts = minutes.map((_, i) => base + (i < extraSteps ? AMOUNT_STEP : 0));
  const leftover = goalMl - amounts.reduce((a, b) => a + b, 0);
  if (leftover > 0) amounts[count - 1] += leftover; // goal not a multiple of 10

  return minutes.map((m, i) => {
    const time = minutesToTime(m);
    return {
      id: `sched-auto-${time.replace(':', '')}`,
      time,
      amountMl: Math.min(amounts[i], ENTRY_LIMITS.max),
      description: partOfDay(m),
      enabled: true,
    };
  });
}

/**
 * Pure: schedule items with today's state (completed | due | upcoming | paused).
 * Shared by the browser app and the Telegram bot server.
 */
export function buildStatusList(items, todayEntries, now) {
  const nowMin = minutesOfDay(now);
  return items.map((item) => {
    const entry = todayEntries.find((e) => e.scheduleItemId === item.id) ?? null;
    let state;
    if (entry) state = 'completed';
    else if (!item.enabled) state = 'paused';
    else state = timeToMinutes(item.time) <= nowMin ? 'due' : 'upcoming';
    return { ...item, entry, completed: Boolean(entry), state };
  });
}

export class DrinkingSchedule extends EventTarget {
  #items = [];
  /** The user's own schedule while a generated one is active, else null. */
  #backup = null;
  #tracker;

  /** @param {import('./water-tracker.js').WaterTracker} tracker */
  constructor(tracker) {
    super();
    this.#tracker = tracker;
    this.reload();
  }

  reload() {
    this.#items = storage.loadSchedule();
    this.#backup = storage.loadScheduleBackup();
  }

  get items() { return this.#items.map((item) => ({ ...item })); }

  /** True while the list is generated from interval settings (not hand-edited). */
  get isGenerated() { return this.#backup !== null; }

  /** Replace the list with a generated one, keeping the user's own list aside. */
  useGenerated(items) {
    if (!this.#backup) {
      this.#backup = this.#items;
      storage.saveScheduleBackup(this.#backup);
    }
    if (JSON.stringify(items) === JSON.stringify(this.#items)) return false;
    this.#items = items;
    this.#save('generate');
    return true;
  }

  /** Go back to the user's own list (if a generated one is active). */
  restoreCustom() {
    if (!this.#backup) return false;
    this.#items = this.#backup;
    this.#backup = null;
    storage.saveScheduleBackup(null);
    this.#save('restore');
    return true;
  }

  getItem(id) {
    const item = this.#items.find((i) => i.id === id);
    return item ? { ...item } : null;
  }

  add(input) {
    const result = validateScheduleInput(input, this.#items);
    if (!result.ok) return result;
    const item = { id: createId('sched'), ...result.value };
    this.#items = sortSchedule([...this.#items, item]);
    this.#save('add');
    return { ok: true, value: item };
  }

  update(id, input) {
    if (!this.getItem(id)) return { ok: false, field: 'time', error: 'This item no longer exists.' };
    const result = validateScheduleInput(input, this.#items, id);
    if (!result.ok) return result;
    this.#items = sortSchedule(this.#items.map((i) => (i.id === id ? { ...i, ...result.value } : i)));
    this.#save('update');
    return { ok: true, value: this.getItem(id) };
  }

  /** Removing an item does NOT delete water already drunk for it today. */
  remove(id) {
    const before = this.#items.length;
    this.#items = this.#items.filter((i) => i.id !== id);
    if (this.#items.length !== before) this.#save('remove');
    return this.#items.length !== before;
  }

  restoreDefaults() {
    this.#items = createDefaultSchedule();
    this.#save('reset');
  }

  isCompleted(id) { return this.#tracker.findScheduleEntry(id) !== null; }

  /**
   * Mark an item as drunk. Creates exactly one entry; a second call for the
   * same item on the same day is a no-op (added: false).
   */
  complete(id) {
    const item = this.getItem(id);
    if (!item) return { added: false, entry: null, goalJustReached: false };
    return this.#tracker.addEntry(item.amountMl, { source: 'schedule', scheduleItemId: id });
  }

  /** Undo a completion: removes the entry that the completion created. */
  uncomplete(id) {
    const entry = this.#tracker.findScheduleEntry(id);
    return entry ? this.#tracker.removeEntry(entry.id) : null;
  }

  /** Items with today's state: completed | due | upcoming | paused. */
  getStatusList(now = this.#tracker.now()) {
    return buildStatusList(this.#items, this.#tracker.getTodayEntries(), now);
  }

  /** Counts for active (enabled) items. */
  getSummary() {
    const active = this.getStatusList().filter((i) => i.enabled);
    return {
      total: active.length,
      completed: active.filter((i) => i.completed).length,
      plannedMl: active.reduce((sum, i) => sum + i.amountMl, 0),
      completedMl: active.filter((i) => i.completed).reduce((sum, i) => sum + i.entry.amountMl, 0),
    };
  }

  #save(action) {
    storage.saveSchedule(this.#items);
    this.dispatchEvent(new CustomEvent('change', { detail: { action } }));
  }
}

/* ===========================================================================
 * View
 * ========================================================================= */

const STATE_LABEL = { due: 'Due now', upcoming: 'Upcoming', paused: 'Paused' };

/**
 * @param {{ schedule: DrinkingSchedule, toast: Function, $: Function,
 *           describeGenerated: () => string }} deps
 */
export function createScheduleView({ schedule, toast, $, describeGenerated }) {
  const list = $('schedule-list');
  const formSlot = $('schedule-form-slot');
  const addButton = $('schedule-add-btn');
  /** null | 'new' | item id */
  let editingId = null;

  addButton.addEventListener('click', () => openEditor('new'));
  $('schedule-reset-btn').addEventListener('click', () => {
    // eslint-disable-next-line no-alert
    if (!window.confirm('Replace your schedule with the default 6 × 250 ml plan? Drinks already recorded today are kept.')) return;
    schedule.restoreDefaults();
    toast('Default schedule restored.', { type: 'info' });
  });

  function openEditor(id) {
    editingId = id;
    renderNow();
  }

  function closeEditor() {
    editingId = null;
    renderNow();
  }

  function toggle(item, checkbox) {
    if (checkbox.checked) {
      const result = schedule.complete(item.id);
      if (result.added) {
        toast(`${formatTime12(item.time)} drink recorded: +${formatMl(result.entry.amountMl)}.`, { type: 'success' });
        if (result.goalJustReached) {
          setTimeout(() => toast('Daily goal reached! Great job staying hydrated.', { type: 'success' }), 350);
        }
      } else {
        toast('Already recorded for today — not counted twice.', { type: 'info' });
      }
    } else {
      const removed = schedule.uncomplete(item.id);
      if (removed) toast(`Removed ${formatMl(removed.amountMl)} from today.`, { type: 'info' });
    }
  }

  function remove(item) {
    const extra = schedule.isCompleted(item.id) ? ' The drink you already recorded today will be kept.' : '';
    // eslint-disable-next-line no-alert
    if (!window.confirm(`Delete the ${formatTime12(item.time)} drink from your schedule?${extra}`)) return;
    schedule.remove(item.id);
    toast('Schedule item deleted.', { type: 'info' });
  }

  function buildRow(item) {
    const checkboxId = `sched-check-${item.id}`;
    const checkbox = el('input', {
      type: 'checkbox', id: checkboxId, class: 'schedule-checkbox', checked: item.completed,
      onchange: (event) => toggle(item, event.currentTarget),
    });
    const badge = item.completed
      ? el('span', { class: 'badge badge-completed' }, `Done ${formatClock(item.entry.timestamp)}`)
      : el('span', { class: `badge badge-${item.state}` }, STATE_LABEL[item.state]);

    return el('li', { class: `schedule-item is-${item.state}` },
      el('label', { class: 'schedule-check', for: checkboxId },
        checkbox,
        el('span', { class: 'checkmark', 'aria-hidden': 'true' }, icon('check', 'icon icon-check')),
        el('span', { class: 'schedule-main' },
          el('span', { class: 'schedule-time-row' },
            el('span', { class: 'schedule-time' }, formatTime12(item.time)), badge),
          el('span', { class: 'schedule-desc' }, item.description || 'Drink water')),
        el('span', { class: 'schedule-amount' },
          formatMl(item.completed ? item.entry.amountMl : item.amountMl))),
      schedule.isGenerated ? null : el('div', { class: 'schedule-actions' },
        el('button', {
          type: 'button', class: 'icon-btn', 'aria-label': `Edit ${formatTime12(item.time)} drink`,
          title: 'Edit', onclick: () => openEditor(item.id),
        }, icon('edit')),
        el('button', {
          type: 'button', class: 'icon-btn icon-btn-danger', 'aria-label': `Delete ${formatTime12(item.time)} drink`,
          title: 'Delete', onclick: () => remove(item),
        }, icon('delete'))));
  }

  function buildEditor(item) {
    const isNew = !item;
    const prefix = isNew ? 'sched-new' : `sched-edit-${item.id}`;
    const timeInput = el('input', {
      type: 'time', id: `${prefix}-time`, required: true, value: item?.time ?? '09:00',
    });
    const amountInput = el('input', {
      type: 'number', id: `${prefix}-amount`, required: true, inputmode: 'numeric',
      min: ENTRY_LIMITS.min, max: ENTRY_LIMITS.max, step: 1, value: String(item?.amountMl ?? 250),
    });
    const descInput = el('input', {
      type: 'text', id: `${prefix}-desc`, maxlength: DESCRIPTION_MAX, placeholder: 'e.g. Before a meeting',
      value: item?.description ?? '', autocomplete: 'off',
    });
    const enabledInput = el('input', { type: 'checkbox', id: `${prefix}-enabled`, checked: item?.enabled ?? true });
    const error = el('p', { class: 'field-error', role: 'alert', hidden: true });
    const fields = { time: timeInput, amount: amountInput, description: descInput };

    const form = el('form', {
      class: 'schedule-editor', novalidate: true, 'aria-label': isNew ? 'Add drink' : 'Edit drink',
      onsubmit: (event) => {
        event.preventDefault();
        const input = {
          time: timeInput.value, amountMl: amountInput.value,
          description: descInput.value, enabled: enabledInput.checked,
        };
        for (const f of Object.values(fields)) f.setAttribute('aria-invalid', 'false');
        const result = isNew ? schedule.add(input) : schedule.update(item.id, input);
        if (!result.ok) {
          error.textContent = result.error;
          error.hidden = false;
          fields[result.field]?.setAttribute('aria-invalid', 'true');
          fields[result.field]?.focus();
          return;
        }
        toast(isNew ? 'Drink added to your schedule.' : 'Schedule updated.', { type: 'success' });
        closeEditor();
      },
      onkeydown: (event) => { if (event.key === 'Escape') closeEditor(); },
    },
    el('div', { class: 'editor-grid' },
      el('div', { class: 'field' }, el('label', { for: timeInput.id }, 'Time'), timeInput),
      el('div', { class: 'field' }, el('label', { for: amountInput.id }, 'Amount (ml)'), amountInput),
      el('div', { class: 'field field-wide' }, el('label', { for: descInput.id }, 'Note (optional)'), descInput)),
    el('label', { class: 'inline-check', for: enabledInput.id }, enabledInput,
      el('span', {}, 'Active (include in reminders and daily plan)')),
    !isNew && item.completed
      ? el('p', { class: 'hint' }, 'Today’s recorded drink keeps its original amount; changes apply from now on.')
      : null,
    error,
    el('div', { class: 'editor-actions' },
      el('button', { type: 'button', class: 'btn btn-ghost', onclick: closeEditor }, 'Cancel'),
      el('button', { type: 'submit', class: 'btn btn-primary' }, isNew ? 'Add drink' : 'Save')));

    // Focus the first field once it is in the document.
    queueMicrotask(() => timeInput.focus());
    return form;
  }

  function renderNow() {
    const items = schedule.getStatusList();
    const summary = schedule.getSummary();

    replaceChildren(list, items.map((item) => (
      editingId === item.id ? el('li', { class: 'schedule-item is-editing' }, buildEditor(item)) : buildRow(item)
    )));
    replaceChildren(formSlot, editingId === 'new' ? buildEditor(null) : null);

    // A generated schedule is edited in Settings, not here.
    const generated = schedule.isGenerated;
    $('schedule-edit-actions').hidden = generated;
    addButton.hidden = editingId === 'new';
    $('schedule-auto-note').hidden = !generated;
    if (generated) $('schedule-auto-text').textContent = describeGenerated();

    $('schedule-empty').hidden = items.length > 0 || editingId === 'new';
    $('schedule-summary').textContent = summary.total
      ? `${summary.completed} of ${summary.total} completed`
      : 'No active drinks scheduled';
    $('schedule-total').textContent = formatMl(summary.plannedMl);
    $('tab-schedule-count').textContent = summary.total ? `${summary.completed}/${summary.total}` : '';
    const progress = summary.total ? summary.completed / summary.total : 0;
    $('schedule-progress-bar').style.width = `${Math.round(progress * 100)}%`;
  }

  /** Re-render, but never while the user is typing in an editor (avoids losing input). */
  function render() {
    if (editingId === null) renderNow();
    // Otherwise the editor's Save/Cancel re-renders with fresh data.
  }

  return { render };
}
