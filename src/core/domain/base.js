import { DEFAULT_TIME_ZONE } from '../dates.js';
import { seed } from '../../data/seed.js';
/** @import { WorkspacePrefs, NotifPrefs, WorkspaceData, WorkspaceState } from '../../../types/fork-domain.js' */

export class DomainError extends Error {
  /** @param {string} message */
  constructor(message, status = 400) {
    super(message);
    this.name = 'DomainError';
    this.status = status;
  }
}

/** @type {Readonly<Omit<WorkspacePrefs, 'hiddenProjects'>> & { readonly hiddenProjects: readonly string[] }} */
export const DEFAULT_PREFS = Object.freeze({
  theme: 'system',
  accent: 'indigo',
  side: 'comfortable',
  density: 'comfortable',
  weekStart: 1,
  dateFmt: 'MMM d',
  lang: 'English (US)',
  tz: DEFAULT_TIME_ZONE,
  motion: 'system',
  home: 'home',
  openTasks: 'drawer',
  name: 'Mitch Fultz',
  title: '',
  hidePersonal: false,
  hiddenProjects: Object.freeze(/** @type {string[]} */ ([])),
});

/** @type {Readonly<Record<string, number>>} */
export const RECUR_DAYS = Object.freeze({ Daily: 1, Weekly: 7, 'Every 2 weeks': 14, Monthly: 30 });
// Measured across 42 completed agent claims on m1-mbp: p50 = 39.7m, p95 = 164.6m, max = 175.8m (2.93h),
// vs orphaned claims (e.g. ABR-203 at 73.3h). 4h clears abandoned claims same-day without expiring real runs.
export const DEFAULT_CLAIM_TTL_MS = 4 * 60 * 60 * 1000;
// CLI `gr8r inbox` truncates table snippets at 120 chars and Web Inbox/Home render a 1-line `.trunc` summary;
// 240 (2x CLI width) preserves 1-line summaries while preventing 4.5 KB comment bloat across 2,919 notif rows.
export const MAX_SUMMARY_CHARS = 240;

/** @returns {WorkspaceState} */
export function createDefaultState(now = Date.now()) {
  return {
    data: seed(now),
    prefs: { ...DEFAULT_PREFS, hiddenProjects: [...DEFAULT_PREFS.hiddenProjects] },
    views: {},
    collapsed: false,
  };
}

/** @type {ReadonlySet<string>} */
export const UNSAFE_OBJECT_IDS = Object.freeze(new Set(['__proto__', 'constructor', 'prototype']));
/** @param {string|null|undefined} value @returns {value is string} */
export function hasText(value) {
  return typeof value === 'string' && value !== '';
}
/** @param {string|null|undefined} value */
export function nonEmpty(value) {
  return hasText(value) ? value : undefined;
}
/** @param {number|null|undefined} value @returns {value is number} */
export function hasNumber(value) {
  return typeof value === 'number' && Boolean(value);
}
/** @param {number|null|undefined} value */
export function nonZero(value) {
  return hasNumber(value) ? value : undefined;
}
/** @template Row @param {Row[]|null|undefined} rows */
export function rowsOf(rows) {
  return Array.isArray(rows) ? rows : [];
}

/** @param {Partial<WorkspaceData>} data @returns {NotifPrefs} */
export function notificationPreferences(data) {
  return data.notifPrefs ?? {};
}
/** @template T @param {T} v @returns {v is T & Record<string, unknown>} */
export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** @param {unknown} value @param {string} message @returns {string | undefined} */
export function optionalString(value, message) {
  if (value === undefined || value === null) {
    return;
  }
  if (typeof value !== 'string') {
    throw new DomainError(message);
  }
  return value;
}

/** @param {unknown} value @param {string} name @returns {boolean | undefined} */
export function optionalBoolean(value, name) {
  if (value === undefined) {
    return;
  }
  if (typeof value !== 'boolean') {
    throw new DomainError(`${name} must be a boolean`);
  }
  return value;
}

/** @param {string | undefined} id @param {{id: string}[] | Set<string>} rows @param {string} kind @returns {string | undefined} */
export function validateNewRecordId(id, rows, kind) {
  if (id === undefined) {
    return;
  }
  if (id.trim() === '' || UNSAFE_OBJECT_IDS.has(id)) {
    throw new DomainError(`Invalid ${kind} id "${id}"`);
  }
  if (rows instanceof Set ? rows.has(id) : rowsOf(rows).some(row => row.id === id)) {
    throw new DomainError(`${kind} id "${id}" already exists`, 409);
  }
  return id;
}

/** @template Row @param {Row[] | undefined | null} value @param {string} name @returns {Row[]} */
export function requireArray(value, name) {
  if (!Array.isArray(value)) {
    throw new DomainError(name + ' must be an array');
  }
  return value;
}
