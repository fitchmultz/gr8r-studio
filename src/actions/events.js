/* =====================================================================
   EVENT WIRING
   ===================================================================== */
import { $$ } from '../core/utils.js';
import { S } from '../core/store.js';
import { focusKey, render } from '../shell/render.js';
import { closePop, placePop } from '../overlays/popovers.js';
import { focusPopover, watchPopoverViewport } from '../overlays/popover-interaction.js';
import { A, BLUR, DBL, IN } from './actions.js';

// Commit on focusout, but don't replace the click target while the pointer is down.
let press;
document.addEventListener(
  'pointerdown',
  e => {
    press = {};
    S.ui.modalBgDown = e.target.matches('.modal-wrap') ? e.target : null;
  },
  true,
);
const endPointer = () => {
  if (press?.refresh) requestAnimationFrame(press.refresh);
  press = null;
};
document.addEventListener('pointerup', endPointer, true);
document.addEventListener('pointercancel', endPointer, true);
document.addEventListener(
  'click',
  e => {
    if (S.ui.suppressClick) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const el = e.target.closest('[data-a]');
    const inPop = e.target.closest('[data-pop-root]');
    if (S.ui.pop && !inPop) {
      const trig = el && (el.dataset.a === 'pop' || el.dataset.a === 'ctxBtn' || el.dataset.a === 'addFilter');
      if (!trig) {
        S.ui.pop = null;
        if (!el) {
          render();
          return;
        }
      }
    }
    if (S.ui.mention && !e.target.closest('.cbox') && !(el && el.dataset.a === 'pickMention')) {
      S.ui.mention = null;
      if (!el) render();
    }
    if (!el || (e.target.closest('a[href]') && !el.closest('a[href]'))) return;
    if (el.tagName === 'BUTTON' || (el.tagName === 'INPUT' && el.type === 'checkbox' && el.dataset.a)) e.preventDefault();
    const fn = A[el.dataset.a];
    if (fn) {
      e.stopPropagation();
      fn(el, e);
    }
  },
  false,
);
document.addEventListener('dblclick', e => {
  const el = e.target.closest('[data-dbl]');
  if (el && DBL[el.dataset.dbl]) DBL[el.dataset.dbl](el, e);
});
document.addEventListener('contextmenu', e => {
  const el = e.target.closest('[data-ctx]');
  if (!el || e.target.closest('input,textarea,[contenteditable]')) return;
  e.preventDefault();
  S.ui.popOpener = focusKey(el);
  S.ui.pop = { type: 'ctx', ctx: el.dataset.ctx, id: el.dataset.id, key: el.dataset.key, vid: el.dataset.vid, x: e.clientX, y: e.clientY, top: e.clientY };
  if (el.dataset.ctx === 'column') S.ui.pop.key = el.dataset.key;
  render();
  focusPopover(document.querySelector('.pop.floating'));
});
export const isChangeEl = el => el.matches('select, input[type=checkbox], input[type=radio], input[type=file], input[type=date]');
document.addEventListener('input', e => {
  const el = e.target;
  if (!el.dataset || !el.dataset.in || isChangeEl(el)) return;
  IN[el.dataset.in]?.(el, e);
});
document.addEventListener('change', e => {
  const el = e.target;
  if (!el.dataset || !el.dataset.in || !isChangeEl(el)) return;
  IN[el.dataset.in]?.(el, e);
});
document.addEventListener('compositionstart', e => {
  if (S.ui.palette && e.target?.id === 'pal-in') S.ui.palette.composing = true;
});
document.addEventListener('compositionend', e => {
  const pl = S.ui.palette;
  if (!pl || e.target?.id !== 'pal-in') return;
  pl.composing = false;
  pl.q = e.target.value;
  pl.hl = 0;
  render();
});
document.addEventListener('submit', e => {
  e.preventDefault();
  const f = e.target;
  const n = f.dataset.submit;
  if (n && A[n]) A[n](f, e);
});
document.addEventListener('focusout', e => {
  const el = e.target;
  if (!BLUR[el.dataset.blur]?.(el)) return;
  const refresh = () => {
    if (el.isConnected) render();
  };
  if (press) press.refresh = refresh;
  else requestAnimationFrame(refresh);
});
document.addEventListener('mouseover', e => {
  const el = e.target.closest?.('[data-hover-i]');
  if (!el || !S.ui.palette) return;
  const i = +el.dataset.hoverI;
  if (S.ui.palette.hl === i) return;
  S.ui.palette.hl = i;
  $$('.pi.hl').forEach(x => x.classList.remove('hl'));
  el.classList.add('hl');
});
export const stopPopoverViewport = watchPopoverViewport(window, { place: placePop, close: closePop });
document.addEventListener(
  'scroll',
  () => {
    if (S.ui.mention) placePop();
  },
  true,
);
try {
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (S.prefs.theme === 'system') render();
  });
} catch {
  /* not supported here; safe to skip */
}
