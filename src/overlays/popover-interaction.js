export function focusPopover(el, activation) {
  if (!el || (activation?.detail > 0 && (activation.pointerType === 'touch' || activation.sourceCapabilities?.firesTouchEvents))) return;
  const first = el.querySelector('input[data-pop-q]') || el.querySelector('.mi[aria-checked="true"]') || el.querySelector('.mi, button, input');
  first?.focus({ preventScroll: true });
}

export function positionPopover(el, anchor, viewport) {
  const visual = viewport.visualViewport;
  const top = (visual?.offsetTop ?? 0) + 8;
  const height = visual?.height ?? viewport.innerHeight;
  const bottom = top + height - 16;
  el.style.setProperty('--pop-available-height', `${Math.max(0, height - 16)}px`);
  const { offsetWidth: w, offsetHeight: h } = el;
  let { x, y } = anchor;
  if (x + w > viewport.innerWidth - 8) x = Math.max(8, (anchor.right ? x : x + (anchor.w || 0)) - w);
  if (y + h > bottom) y = (anchor.top != null ? anchor.top - 4 : y) - h;
  y = Math.max(top, Math.min(y, bottom - h));
  el.style.left = x + 'px';
  el.style.top = y + 'px';
}

export function watchPopoverViewport(viewport, { place, close }) {
  let lastWidth = viewport.innerWidth;
  let disposed = false;
  const visual = viewport.visualViewport;
  const onResize = () => {
    if (disposed) return;
    const widthChanged = Math.abs(viewport.innerWidth - lastWidth) > 1;
    lastWidth = viewport.innerWidth;
    if (widthChanged) close();
    else place();
  };
  viewport.addEventListener('resize', onResize);
  visual?.addEventListener('resize', place);
  visual?.addEventListener('scroll', place);
  return () => {
    if (disposed) return;
    disposed = true;
    viewport.removeEventListener?.('resize', onResize);
    visual?.removeEventListener?.('resize', place);
    visual?.removeEventListener?.('scroll', place);
  };
}
