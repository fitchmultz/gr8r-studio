/* Pure date, string, and ID helpers shared by browser UI and Node server. */
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const uid = (p = 'x') => p + Math.random().toString(36).slice(2, 8);
export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export const DAY = 864e5;
export const sod = d => {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
};
export const DEFAULT_TIME_ZONE = 'America/Los_Angeles';
export const TIME_ZONES = [
  [DEFAULT_TIME_ZONE, 'Pacific Time'],
  ['America/Boise', 'Mountain Time (Boise, ID)'],
  ['America/New_York', 'Eastern Time'],
  ['Europe/London', 'London'],
  ['Europe/Berlin', 'Berlin'],
  ['Asia/Singapore', 'Singapore'],
];
const defaultZone = { id: DEFAULT_TIME_ZONE, formatter: new Intl.DateTimeFormat('en-US', { timeZone: DEFAULT_TIME_ZONE }) };
const KNOWN_ZONES = new Map();
for (const [id, label] of TIME_ZONES) {
  const entry = id === DEFAULT_TIME_ZONE ? defaultZone : { id, formatter: new Intl.DateTimeFormat('en-US', { timeZone: id }) };
  KNOWN_ZONES.set(id, entry);
  KNOWN_ZONES.set(label, entry);
}
function resolveZone(value) {
  if (typeof value !== 'string' || !value || value === DEFAULT_TIME_ZONE) return defaultZone;
  const known = KNOWN_ZONES.get(value);
  if (known) return known;
  // Older workspaces saved the display label, sometimes with a fixed GMT offset.
  const name = value.replace(/^\(GMT[+-]\d\d:\d\d\) /, '');
  const byLabel = KNOWN_ZONES.get(name);
  if (byLabel) return byLabel;
  if (!name) return defaultZone;
  try {
    return { id: value, formatter: new Intl.DateTimeFormat('en-US', { timeZone: value }) };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return defaultZone;
  }
}
export const timeZoneId = value => resolveZone(value).id;

export function todayDate(now = Date.now(), tz) {
  const instant = new Date(now);
  if (Number.isNaN(instant.getTime())) return instant;
  // Project instants onto the calendar. Date-only fields already represent a day and must never shift.
  const parts = resolveZone(tz).formatter.formatToParts(instant);
  const { year, month, day } = Object.fromEntries(parts.map(({ type, value }) => [type, Number(value)]));
  return new Date(year, month - 1, day);
}
export const iso = d => {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};
export function isIsoDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = parse(s);
  return !!d && !Number.isNaN(d.getTime()) && iso(d) === s;
}
export const parse = s => {
  if (!s) return null;
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
};
export const addD = (d, n) => {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
};
export const dOff = (n, base = todayDate()) => iso(addD(base, n));
export const diffD = (a, b) => Math.round((sod(a) - sod(b)) / DAY);
export const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const MONL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const WDL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const minsAgo = (m, now = Date.now()) => now - m * 6e4;

export function formatDateWith(s, fmt = 'MMM d', long = false, refToday = todayDate()) {
  const d = typeof s === 'string' ? parse(s) : s;
  if (!d) return '';
  if (fmt === 'd/M') return `${d.getDate()}/${d.getMonth() + 1}${long ? '/' + d.getFullYear() : ''}`;
  if (fmt === 'M/d') return `${d.getMonth() + 1}/${d.getDate()}${long ? '/' + d.getFullYear() : ''}`;
  if (fmt === 'yyyy-MM-dd') return iso(d);
  return `${MON[d.getMonth()]} ${d.getDate()}${long || d.getFullYear() !== refToday.getFullYear() ? ', ' + d.getFullYear() : ''}`;
}
