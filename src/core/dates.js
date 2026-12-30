/* Pure date, string, and ID helpers shared by browser UI and Node server. */

/** @type {Record<string, string>} */
const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/**
 * @param {unknown} s
 * @returns {string}
 */
export function toText(s) {
  if (typeof s === 'string') {
    return s;
  }
  if (s === null || s === undefined) {
    return '';
  }
  /** @type {unknown} */
  const value = s;
  return String(value);
}

/**
 * @param {unknown} s
 * @returns {string}
 */
export const esc = s => toText(s).replace(/[&<>"']/g, c => HTML_ESCAPES[c] ?? c);

/**
 * @param {string} [p]
 * @returns {string}
 */
export const uid = (p = 'x') => p + Math.random().toString(36).slice(2, 8);

/**
 * @param {number} v
 * @param {number} a
 * @param {number} b
 * @returns {number}
 */
export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export const DAY = 864e5;

/**
 * @param {Date | string | number} d
 * @returns {Date}
 */
export const sod = d => {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
};

export const DEFAULT_TIME_ZONE = 'America/Los_Angeles';

/** @type {ReadonlyArray<readonly [string, string]>} */
const PRESET_ZONES = [
  [DEFAULT_TIME_ZONE, 'Pacific Time'],
  ['America/Boise', 'Mountain Time (Boise, ID)'],
  ['America/New_York', 'Eastern Time'],
  ['Europe/London', 'London'],
  ['Europe/Berlin', 'Berlin'],
  ['Asia/Singapore', 'Singapore'],
];

const zoneLabels = new Map(PRESET_ZONES);
const zoneIds = new Set([...zoneLabels.keys(), 'UTC', ...Intl.supportedValuesOf('timeZone')]);
/** @type {ReadonlyArray<readonly [string, string]>} */
export const TIME_ZONES = [...zoneIds].map(id => [id, zoneLabels.get(id) ?? id.replaceAll('_', ' ').replaceAll('/', ' · ')]);

/** @typedef {{ id: string; formatter: Intl.DateTimeFormat }} ZoneEntry */

/** @type {ZoneEntry} */
const defaultZone = { id: DEFAULT_TIME_ZONE, formatter: new Intl.DateTimeFormat('en-US', { timeZone: DEFAULT_TIME_ZONE }) };

const MAX_CUSTOM_ZONES = 64;

/** @type {Map<string, ZoneEntry>} */
const PRESET_ZONE_MAP = new Map();
for (const [id, label] of PRESET_ZONES) {
  const entry = id === DEFAULT_TIME_ZONE ? defaultZone : { id, formatter: new Intl.DateTimeFormat('en-US', { timeZone: id }) };
  PRESET_ZONE_MAP.set(id, entry);
  PRESET_ZONE_MAP.set(label, entry);
}

/** @type {Map<string, ZoneEntry>} */
const CUSTOM_ZONES = new Map();

/**
 * @param {string} key
 * @returns {ZoneEntry | undefined}
 */
function getCustomZone(key) {
  const entry = CUSTOM_ZONES.get(key);
  if (entry === undefined) {
    return;
  }
  CUSTOM_ZONES.delete(key);
  CUSTOM_ZONES.set(key, entry);
  return entry;
}

/**
 * @param {string} key
 * @param {ZoneEntry} entry
 */
function cacheCustomZone(key, entry) {
  if (CUSTOM_ZONES.size >= MAX_CUSTOM_ZONES) {
    const oldest = CUSTOM_ZONES.keys().next().value;
    if (oldest !== undefined) {
      CUSTOM_ZONES.delete(oldest);
    }
  }
  CUSTOM_ZONES.set(key, entry);
}

/**
 * @param {unknown} value
 * @returns {ZoneEntry}
 */
function resolveZone(value) {
  if (typeof value !== 'string' || value.length === 0 || value === DEFAULT_TIME_ZONE) {
    return defaultZone;
  }
  const known = PRESET_ZONE_MAP.get(value) ?? getCustomZone(value);
  if (known) {
    return known;
  }
  // Older workspaces saved the display label, sometimes with a fixed GMT offset.
  const name = value.replace(/^\(GMT[+-]\d\d:\d\d\) /, '');
  const byLabel = PRESET_ZONE_MAP.get(name);
  if (byLabel) {
    return byLabel;
  }
  if (name.length === 0) {
    return defaultZone;
  }
  try {
    const entry = { id: value, formatter: new Intl.DateTimeFormat('en-US', { timeZone: value }) };
    cacheCustomZone(value, entry);
    return entry;
  } catch (error) {
    if (!(error instanceof RangeError)) {
      throw error;
    }
    return defaultZone;
  }
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export const timeZoneId = value => resolveZone(value).id;

/**
 * @param {number | Date | string} [now]
 * @param {string} [tz]
 * @returns {Date}
 */
export function todayDate(now = Date.now(), tz) {
  const instant = new Date(now);
  if (Number.isNaN(instant.getTime())) {
    return instant;
  }
  // Project instants onto the calendar. Date-only fields already represent a day and must never shift.
  const parts = resolveZone(tz).formatter.formatToParts(instant);
  let year = 0;
  let month = 1;
  let day = 1;
  for (const part of parts) {
    if (part.type === 'year') {
      year = Number(part.value);
    } else if (part.type === 'month') {
      month = Number(part.value);
    } else if (part.type === 'day') {
      day = Number(part.value);
    }
  }
  return new Date(year, month - 1, day);
}

/**
 * @param {Date | string | number} d
 * @returns {string}
 */
export const iso = d => {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};

/**
 * @param {unknown} s
 * @returns {s is string}
 */
export function isIsoDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return false;
  }
  const d = parse(s);
  return d !== null && !Number.isNaN(d.getTime()) && iso(d) === s;
}

/**
 * @param {string | null | undefined} s
 * @returns {Date | null}
 */
export const parse = s => {
  if (s === null || s === undefined || s.length === 0) {
    return null;
  }
  const parts = s.split('-');
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  return new Date(y, m - 1, d);
};

/**
 * @param {Date | string | number} d
 * @param {number} n
 * @returns {Date}
 */
export const addD = (d, n) => {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
};

/**
 * @param {number} n
 * @param {Date | string | number} [base]
 * @returns {string}
 */
export const dOff = (n, base = todayDate()) => iso(addD(base, n));

/**
 * @param {Date | string | number} a
 * @param {Date | string | number} b
 * @returns {number}
 */
export const diffD = (a, b) => Math.round((sod(a).getTime() - sod(b).getTime()) / DAY);

export const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const MONL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const WDL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * @param {number} m
 * @param {number} [now]
 * @returns {number}
 */
export const minsAgo = (m, now = Date.now()) => now - m * 6e4;

/**
 * @param {string | Date | null | undefined} s
 * @param {string} [fmt]
 * @param {boolean} [long]
 * @param {Date} [refToday]
 * @returns {string}
 */
export function formatDateWith(s, fmt = 'MMM d', long = false, refToday = todayDate()) {
  const d = typeof s === 'string' ? parse(s) : (s ?? null);
  if (!d || Number.isNaN(d.getTime())) {
    return '';
  }
  const yearSuffix = long ? `/${d.getFullYear()}` : '';
  if (fmt === 'd/M') {
    return `${d.getDate()}/${d.getMonth() + 1}${yearSuffix}`;
  }
  if (fmt === 'M/d') {
    return `${d.getMonth() + 1}/${d.getDate()}${yearSuffix}`;
  }
  if (fmt === 'yyyy-MM-dd') {
    return iso(d);
  }
  const monthName = MON[d.getMonth()] ?? '';
  const showYear = long || d.getFullYear() !== refToday.getFullYear();
  return `${monthName} ${d.getDate()}${showYear ? `, ${d.getFullYear()}` : ''}`;
}
