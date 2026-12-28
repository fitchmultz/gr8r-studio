/* =====================================================================
   SELECT: every <select class="select"> renders as the design-system
   dropdown (trigger button + .pop menu) instead of the browser's native list.
   The native <select> stays in the DOM, visually hidden, as the source of
   truth, so existing `data-in` handlers and form reads keep working.
   ===================================================================== */
import { esc } from '../core/utils.js';
import { ic } from '../core/icons.js';
import { S } from '../core/store.js';

export function enhanceSelects(root = document) {
  for (const sel of root.querySelectorAll('select.select:not([data-enhanced])')) {
    sel.dataset.enhanced = '1';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'select select-btn';
    btn.setAttribute('style', sel.getAttribute('style') || '');
    btn.setAttribute('aria-haspopup', 'listbox');
    btn.setAttribute('aria-expanded', 'false');
    const labelledby = sel.getAttribute('aria-labelledby');
    if (labelledby) btn.setAttribute('aria-labelledby', labelledby);
    else
      btn.setAttribute(
        'aria-label',
        sel.getAttribute('aria-label') || (sel.id && document.querySelector(`label[for="${CSS.escape(sel.id)}"]`)?.textContent) || 'Choose',
      );
    if (sel.id) btn.dataset.for = sel.id;
    btn.dataset.k = sel.id || sel.dataset.k || sel.dataset.in || '';
    if (sel.dataset.key) btn.dataset.key = sel.dataset.key;
    if (sel.dataset.i != null) btn.dataset.i = sel.dataset.i;
    const sync = () => {
      btn.innerHTML = `<span class="trunc">${esc(sel.options[sel.selectedIndex]?.text || '')}</span>`;
    };
    sync();
    sel.classList.add('select-native');
    sel.tabIndex = -1;
    sel.setAttribute('aria-hidden', 'true');
    sel.after(btn);
    sel.addEventListener('change', sync);
    btn.addEventListener('click', e => {
      e.stopPropagation();
      selectMenu.toggle(sel, btn);
    });
    btn.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        selectMenu.open(sel, btn);
      }
    });
  }
}

export const selectMenu = {
  el: null,
  sel: null,
  btn: null,
  toggle(sel, btn) {
    this.sel === sel && this.el ? this.close() : this.open(sel, btn);
  },
  open(sel, btn) {
    this.close();
    if (S.ui.pop && !btn.closest('[data-pop-root]')) {
      S.ui.pop = null;
      document.querySelectorAll('#layer .pop.floating').forEach(el => el.remove());
    }
    const menu = document.createElement('div');
    menu.className = 'pop select-menu enter';
    menu.setAttribute('role', 'listbox');
    menu.setAttribute('data-pop-root', '');
    menu.innerHTML = [...sel.options]
      .map(
        (o, i) =>
          `<button type="button" class="mi" role="option" data-i="${i}" aria-selected="${o.selected}"><span class="trunc grow">${esc(o.text)}</span>${o.selected ? `<span class="ck">${ic('check', 14)}</span>` : ''}</button>`,
      )
      .join('');
    document.body.appendChild(menu);
    const r = btn.getBoundingClientRect();
    menu.style.minWidth = Math.max(r.width, 160) + 'px';
    const below = Math.max(0, innerHeight - r.bottom - 12);
    const above = Math.max(0, r.top - 12);
    const openAbove = below < menu.offsetHeight && above > below;
    menu.style.setProperty('--pop-available-height', Math.max(80, openAbove ? above : below) + 'px');
    const h = menu.offsetHeight,
      w = menu.offsetWidth;
    menu.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + 'px';
    menu.style.top = (openAbove ? Math.max(8, r.top - 4 - h) : Math.min(r.bottom + 4, Math.max(8, innerHeight - h - 8))) + 'px';
    menu.addEventListener('mousedown', e => e.preventDefault());
    menu.addEventListener('click', e => {
      const it = e.target.closest('.mi');
      if (!it) return;
      e.stopPropagation();
      this.pick(+it.dataset.i);
    });
    menu.addEventListener('keydown', e => {
      const items = [...menu.querySelectorAll('.mi')];
      const i = items.indexOf(document.activeElement);
      const focusItem = el => {
        el?.scrollIntoView({ block: 'nearest' });
        el?.focus({ preventScroll: true });
      };
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        focusItem(items[Math.min(items.length - 1, i + 1)]);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        focusItem(items[Math.max(0, i - 1)]);
      } else if (e.key === 'Home') {
        e.preventDefault();
        e.stopPropagation();
        focusItem(items[0]);
      } else if (e.key === 'End') {
        e.preventDefault();
        e.stopPropagation();
        focusItem(items[items.length - 1]);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.close(true);
      } else if (e.key === 'Tab') {
        this.close(true);
      } else if (e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        const now = Date.now();
        this.typed = now - (this.typedAt || 0) > 700 ? e.key.toLowerCase() : (this.typed || '') + e.key.toLowerCase();
        this.typedAt = now;
        const start = this.typed.length === 1 ? (i + 1) % items.length : Math.max(0, i);
        const ordered = [...items.slice(start), ...items.slice(0, start)];
        const hit =
          ordered.find(el => el.textContent.trim().toLowerCase().startsWith(this.typed)) ||
          ordered.find(el => el.textContent.trim().toLowerCase().includes(this.typed));
        focusItem(hit);
      }
    });
    Object.assign(this, { el: menu, sel, btn, typed: '', typedAt: 0 });
    btn.setAttribute('aria-expanded', 'true');
    const active = menu.querySelector('[aria-selected="true"]') || menu.querySelector('.mi');
    active?.scrollIntoView({ block: 'nearest' });
    active?.focus({ preventScroll: true });
  },
  pick(i) {
    const { sel, btn } = this;
    const attrs = btn ? ['k', 'i', 'key'].filter(k => btn.dataset[k] != null).map(k => `[data-${k}="${CSS.escape(btn.dataset[k])}"]`) : [];
    const selector = attrs.length ? `.select-btn${attrs.join('')}` : '';
    this.close(true);
    if (!sel || sel.selectedIndex === i) return;
    sel.selectedIndex = i;
    sel.dispatchEvent(new Event('input', { bubbles: true }));
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const next = btn.isConnected ? btn : selector ? document.querySelector(selector) : null;
    next?.focus({ preventScroll: true });
  },
  close(refocus) {
    if (!this.el) return;
    this.el.remove();
    this.btn?.setAttribute('aria-expanded', 'false');
    if (refocus && this.btn?.isConnected) this.btn.focus({ preventScroll: true });
    this.el = this.sel = this.btn = null;
    this.typed = '';
    this.typedAt = 0;
  },
};
document.addEventListener(
  'mousedown',
  e => {
    if (selectMenu.el && !selectMenu.el.contains(e.target) && !e.target.closest('.select-btn')) selectMenu.close();
  },
  true,
);
addEventListener('resize', () => selectMenu.close());
document.addEventListener(
  'scroll',
  e => {
    if (selectMenu.el && !selectMenu.el.contains(e.target)) selectMenu.close();
  },
  true,
);
