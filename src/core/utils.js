/* =====================================================================
   QUIRE — core: utils, icons, seed data, store, render loop, events
   ===================================================================== */
import { WD, dOff as offsetDate, diffD, formatDateWith, parse, todayDate } from './dates.js';
import { S, TODAY } from './store.js';

// Web fonts load without blocking first paint (the link starts as media=print).
document.querySelectorAll('link[data-font]').forEach(l => {
  l.media = 'all';
});
export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => [...r.querySelectorAll(s)];
export const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
export const MOD = isMac ? '⌘' : 'Ctrl';

/* ---------- dates ---------- */
export { DAY, MON, MONL, WD, WDL, addD, clamp, diffD, esc, formatDateWith, isIsoDate, iso, minsAgo, parse, sod, todayDate, uid } from './dates.js';
export { TODAY };
export const workspaceDate = ts => todayDate(ts, S.prefs.tz);
export const dOff = n => offsetDate(n, workspaceDate());
export function fmtDate(s, long) {
  return formatDateWith(s, S.prefs.dateFmt, long, TODAY);
}
export function relDate(s) {
  if (!s) return '';
  const n = diffD(parse(s), TODAY);
  if (n === 0) return 'Today';
  if (n === 1) return 'Tomorrow';
  if (n === -1) return 'Yesterday';
  if (n > 1 && n < 7) return WD[parse(s).getDay()];
  return fmtDate(s);
}
export function ago(ts) {
  const m = Math.round((Date.now() - ts) / 6e4);
  if (m < 1) return 'just now';
  if (m < 60) return m + 'm ago';
  const h = Math.round(m / 60);
  if (h < 24) return h + 'h ago';
  const d = Math.round(h / 24);
  if (d < 7) return d + 'd ago';
  return fmtDate(workspaceDate(ts));
}
export function dayBucket(ts) {
  const n = diffD(workspaceDate(ts), TODAY);
  if (n === 0) return 'Today';
  if (n === -1) return 'Yesterday';
  if (n > -7) return 'This week';
  return 'Earlier';
}
