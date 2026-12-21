/**
 * utils.js
 * Small, dependency-free helpers shared by every module:
 * local-date handling, time parsing/formatting, number validation and DOM building.
 *
 * All date keys ("YYYY-MM-DD") are based on the user's LOCAL calendar day,
 * never on UTC, so a drink at 23:30 local time always belongs to that local day.
 */

export const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const pad2 = (n) => String(n).padStart(2, '0');

/** Local calendar day of a Date as "YYYY-MM-DD". */
export function toDateKey(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** "YYYY-MM-DD" -> Date at local midnight (or null when invalid). */
export function dateKeyToDate(key) {
  if (typeof key !== 'string' || !DATE_KEY_RE.test(key)) return null;
  const [y, m, d] = key.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  // Reject impossible dates such as 2026-02-31.
  return toDateKey(date) === key ? date : null;
}

/** Add (or subtract) whole calendar days to a date key. */
export function addDays(key, days) {
  const date = dateKeyToDate(key);
  if (!date) return null;
  date.setDate(date.getDate() + days);
  return toDateKey(date);
}

/** "HH:MM" -> minutes since midnight (or null when invalid). */
export function timeToMinutes(time) {
  const match = typeof time === 'string' ? TIME_RE.exec(time) : null;
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/** Minutes since midnight -> "HH:MM". */
export function minutesToTime(minutes) {
  const m = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
}

/** Minutes elapsed since local midnight for a Date. */
export const minutesOfDay = (date) => date.getHours() * 60 + date.getMinutes();

/** "14:00" -> "2:00 PM". */
export function formatTime12(time) {
  const minutes = timeToMinutes(time);
  if (minutes === null) return time ?? '';
  const h = Math.floor(minutes / 60);
  const suffix = h < 12 ? 'AM' : 'PM';
  return `${h % 12 || 12}:${pad2(minutes % 60)} ${suffix}`;
}

/** ISO timestamp -> local "2:05 PM". */
export function formatClock(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return formatTime12(`${pad2(date.getHours())}:${pad2(date.getMinutes())}`);
}

/** 60 -> "1 hour", 90 -> "1½ hours", 45 -> "45 minutes". */
export function formatDuration(minutes) {
  if (minutes < 60) return `${minutes} minutes`;
  const hours = minutes / 60;
  const text = Number.isInteger(hours) ? String(hours) : `${Math.floor(hours)}½`;
  return `${text} hour${hours === 1 ? '' : 's'}`;
}

const numberFormat = new Intl.NumberFormat('en-US');
/** 1500 -> "1,500 ml". */
export const formatMl = (ml) => `${numberFormat.format(Math.round(ml))} ml`;

/** Date key -> "Monday, December 21, 2026" (user locale). */
export function formatLongDate(dateOrKey) {
  const date = typeof dateOrKey === 'string' ? dateKeyToDate(dateOrKey) : dateOrKey;
  if (!date) return '';
  return date.toLocaleDateString(undefined, {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
  });
}

/** Date key -> "Mon, Dec 21". */
export function formatShortDate(key) {
  const date = dateKeyToDate(key);
  if (!date) return key;
  return date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

/**
 * Parse a user-supplied number and check it is an integer within [min, max].
 * Returns the integer, or null when invalid.
 */
export function parseIntInRange(value, min, max) {
  if (value === '' || value === null || value === undefined) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

/** Unique id; uses crypto.randomUUID where available. */
export function createId(prefix = 'id') {
  const random = globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${random}`;
}

export const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/* ---------------------------------------------------------------------------
 * DOM helpers (only touch `document` when called, so the logic modules stay
 * importable from Node for unit tests).
 * ------------------------------------------------------------------------- */

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICON_SPRITE = 'assets/icons/icons.svg';

/** Inline SVG icon referencing the sprite in assets/icons/icons.svg. */
export function icon(name, className = 'icon') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', className);
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `${ICON_SPRITE}#${name}`);
  svg.append(use);
  return svg;
}

/**
 * Tiny element factory. Text is always set via text nodes, never innerHTML,
 * so user-entered descriptions cannot inject markup.
 *
 *   el('button', { class: 'btn', type: 'button', onclick: fn }, 'Save')
 */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2), value);
    } else if (key === 'checked' || key === 'value' || key === 'disabled') node[key] = value;
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  appendChildren(node, children);
  return node;
}

function appendChildren(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

/** Replace all children of a node. */
export function replaceChildren(node, ...children) {
  node.replaceChildren();
  appendChildren(node, children);
}
