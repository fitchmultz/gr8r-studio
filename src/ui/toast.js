/* ---------- toasts ---------- */
import { $, esc } from '../core/utils.js';
import { ic } from '../core/icons.js';
import { save } from '../core/store.js';
import { render } from '../shell/render.js';

export function toast(msg, opt = {}) {
  const host = $('#toasts');
  if (!host) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.setAttribute('role', 'status');
  const icon = opt.kind === 'err' ? ic('circle-alert', 15, 'bad') : opt.kind === 'info' ? ic('info', 15) : ic('circle-check', 15, 'ok');
  el.innerHTML = `${icon}<span class="grow">${esc(msg)}</span>${opt.action ? `<button class="ta">${esc(opt.action)}</button>` : ''}<button class="ibtn ibtn-xs" aria-label="Dismiss">${ic('x', 13)}</button>`;
  const duration = opt.ms || (opt.action ? 8000 : 4200);
  const kill = () => {
    clearTimeout(timer);
    el.inert = true;
    el.classList.add('out');
    setTimeout(() => el.remove(), 160);
  };
  let timer = setTimeout(kill, duration);
  let hovered = false;
  const updateTimer = e => {
    if (e.pointerType === 'touch') return;
    if (e.pointerType) hovered = e.type === 'pointerenter';
    clearTimeout(timer);
    if (!el.inert && !hovered && !el.matches(':focus-within')) timer = setTimeout(kill, duration);
  };
  if (opt.action)
    el.querySelector('.ta').onclick = () => {
      opt.onAction?.();
      kill();
    };
  el.querySelector('.ibtn').onclick = kill;
  for (const event of ['pointerenter', 'pointerleave', 'focusin', 'focusout']) el.addEventListener(event, updateTimer);
  host.appendChild(el);
}
/* Edits stay local until the server acknowledges the pending snapshot. */
export function mutate(fn, opt = {}) {
  fn();
  save();
  if (opt.render !== false) render();
  return true;
}
