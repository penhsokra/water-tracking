/**
 * history.js
 * Daily summaries (mywater_history) and the history view.
 *
 * Today's summary is refreshed whenever entries, the goal or the schedule
 * change. When the date rolls over, yesterday's summary simply stays as it
 * was — the daily reset never deletes anything. Summaries keep the goal that
 * applied on that day, so changing the goal later does not rewrite the past.
 */

import { storage } from './storage.js';
import { computeProgress, sumMl } from './water-tracker.js';
import {
  addDays, el, formatClock, formatMl, formatShortDate, formatTime12, icon, replaceChildren,
} from './utils.js';

const PAGE_SIZE = 14;

/** Pure: build a day summary from that day's entries. */
export function buildDaySummary(date, entries, goalMl, scheduleTotal) {
  const progress = computeProgress(sumMl(entries), goalMl);
  return {
    date,
    totalMl: progress.totalMl,
    drinks: entries.length,
    scheduleCompleted: entries.filter((e) => e.source === 'schedule').length,
    scheduleTotal,
    goalMl: progress.goalMl,
    achieved: progress.goalReached,
  };
}

const sameSummary = (a, b) => a && b && Object.keys(b).every((key) => a[key] === b[key]);

export class HistoryManager extends EventTarget {
  #days = {};
  #tracker;
  #schedule;

  constructor(tracker, schedule) {
    super();
    this.#tracker = tracker;
    this.#schedule = schedule;
    this.reload();
  }

  reload() { this.#days = storage.loadHistory(); }

  /** Create/refresh today's summary from the live data. */
  recordToday() {
    const today = this.#tracker.todayKey();
    const summary = buildDaySummary(
      today,
      this.#tracker.getEntriesForDate(today),
      this.#tracker.goalMl,
      this.#schedule.getSummary().total,
    );
    if (sameSummary(this.#days[today], summary)) return false;
    this.#days[today] = summary;
    storage.saveHistory(this.#days);
    return true;
  }

  /**
   * Make sure every past day that has entries also has a summary
   * (e.g. data restored from an older version). Existing summaries are never overwritten.
   */
  backfillFromEntries() {
    const today = this.#tracker.todayKey();
    let changed = false;
    for (const date of this.#tracker.getDatesWithEntries()) {
      if (date === today || this.#days[date]) continue;
      this.#days[date] = buildDaySummary(date, this.#tracker.getEntriesForDate(date), this.#tracker.goalMl, 0);
      changed = true;
    }
    if (changed) storage.saveHistory(this.#days);
    return changed;
  }

  getDay(date) { return this.#days[date] ? { ...this.#days[date] } : null; }

  /** Previous days, newest first (today excluded). */
  getPastDays() {
    const today = this.#tracker.todayKey();
    return Object.values(this.#days)
      .filter((d) => d.date < today)
      .sort((a, b) => b.date.localeCompare(a.date));
  }

  /** Goal achievement over the last 7 days, including today. */
  getWeekStats() {
    const today = this.#tracker.todayKey();
    let daysMet = 0;
    let totalMl = 0;
    let daysTracked = 0;
    for (let i = 0; i < 7; i += 1) {
      const day = this.#days[addDays(today, -i)];
      if (!day) continue;
      daysTracked += 1;
      totalMl += day.totalMl;
      if (day.achieved) daysMet += 1;
    }
    return { daysMet, daysTracked, averageMl: daysTracked ? Math.round(totalMl / daysTracked) : 0 };
  }
}

/* ===========================================================================
 * View
 * ========================================================================= */

const SOURCE_LABEL = { quick_add: 'Quick add', custom: 'Custom amount', schedule: 'Schedule' };

/**
 * @param {{ history: HistoryManager, tracker: import('./water-tracker.js').WaterTracker,
 *           schedule: import('./drinking-schedule.js').DrinkingSchedule, toast: Function, $: Function }} deps
 */
export function createHistoryView({ history, tracker, schedule, toast, $ }) {
  let visibleDays = PAGE_SIZE;
  const openDays = new Set(); // keep <details> open across re-renders

  $('history-more-btn').addEventListener('click', () => {
    visibleDays += PAGE_SIZE;
    render();
  });

  function sourceLabel(entry) {
    if (entry.source !== 'schedule') return SOURCE_LABEL[entry.source] ?? 'Drink';
    const item = schedule.getItem(entry.scheduleItemId);
    return item ? `Schedule · ${formatTime12(item.time)}` : 'Schedule';
  }

  function entryRow(entry, { deletable }) {
    return el('li', { class: 'log-item' },
      el('span', { class: 'log-time' }, formatClock(entry.timestamp)),
      el('span', { class: 'log-source' }, sourceLabel(entry)),
      el('span', { class: 'log-amount' }, `+${formatMl(entry.amountMl)}`),
      deletable
        ? el('button', {
          type: 'button', class: 'icon-btn icon-btn-danger',
          'aria-label': `Delete ${formatMl(entry.amountMl)} recorded at ${formatClock(entry.timestamp)}`,
          title: 'Delete',
          onclick: () => {
            const removed = tracker.removeEntry(entry.id);
            if (removed) toast(`Removed ${formatMl(removed.amountMl)} from today.`, { type: 'info' });
          },
        }, icon('delete'))
        : null);
  }

  function dayRow(day) {
    const entries = tracker.getEntriesForDate(day.date);
    const percent = Math.round((day.totalMl / day.goalMl) * 100);
    const details = el('details', {
      class: `history-day${day.achieved ? ' is-achieved' : ''}`,
      open: openDays.has(day.date),
      ontoggle: (event) => {
        if (event.currentTarget.open) openDays.add(day.date);
        else openDays.delete(day.date);
      },
    },
    el('summary', {},
      el('span', { class: 'history-date' }, formatShortDate(day.date)),
      el('span', { class: 'history-bar', 'aria-hidden': 'true' },
        el('span', { class: 'history-bar-fill', style: `width:${Math.min(percent, 100)}%` })),
      el('span', { class: 'history-amount' }, formatMl(day.totalMl)),
      el('span', { class: `badge ${day.achieved ? 'badge-completed' : 'badge-missed'}` },
        day.achieved ? 'Goal met' : `${percent}%`)),
    el('dl', { class: 'history-facts' },
      fact('Consumed', `${formatMl(day.totalMl)} of ${formatMl(day.goalMl)}`),
      fact('Drinks', String(day.drinks)),
      fact('Schedule sessions', day.scheduleTotal
        ? `${day.scheduleCompleted} of ${day.scheduleTotal}` : String(day.scheduleCompleted)),
      fact('Daily goal', day.achieved ? 'Achieved' : 'Not reached')),
    entries.length
      ? el('ul', { class: 'log-list' }, entries.map((e) => entryRow(e, { deletable: false })))
      : null);
    return el('li', {}, details);
  }

  function fact(term, value) {
    return el('div', { class: 'fact' }, el('dt', {}, term), el('dd', {}, value));
  }

  function render() {
    // Today
    const todayEntries = tracker.getTodayEntries().slice().reverse(); // newest first
    replaceChildren($('today-log'), todayEntries.map((e) => entryRow(e, { deletable: true })));
    $('today-log-empty').hidden = todayEntries.length > 0;

    // Week stats
    const stats = history.getWeekStats();
    $('history-stats').textContent = stats.daysTracked
      ? `Goal met on ${stats.daysMet} of the last ${stats.daysTracked} tracked day${stats.daysTracked === 1 ? '' : 's'} · average ${formatMl(stats.averageMl)} per day`
      : '';

    // Previous days
    const past = history.getPastDays();
    replaceChildren($('history-list'), past.slice(0, visibleDays).map(dayRow));
    $('history-empty').hidden = past.length > 0;
    $('history-more-btn').hidden = past.length <= visibleDays;
  }

  return { render };
}
