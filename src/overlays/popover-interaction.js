/**
 * @typedef {{ focus: (options?: { preventScroll?: boolean }) => void }} FocusableElement
 * @typedef {{ querySelector: (selector: string) => FocusableElement | null }} FocusContainer
 * @typedef {FocusContainer & {
 *   offsetWidth: number;
 *   offsetHeight: number;
 *   style: { setProperty: (name: string, value: string) => void; left: string; top: string };
 * }} PopoverElement
 * @typedef {{
 *   detail?: number;
 *   pointerType?: string;
 *   sourceCapabilities?: { firesTouchEvents?: boolean } | null;
 * }} PopoverActivation
 * @typedef {{
 *   x: number;
 *   y: number;
 *   w?: number;
 *   top?: number | null;
 *   right?: boolean;
 * }} PopoverAnchor
 * @typedef {{
 *   offsetTop?: number;
 *   height?: number;
 *   addEventListener: (type: string, listener: () => void) => void;
 *   removeEventListener?: (type: string, listener: () => void) => void;
 * }} PopoverVisualViewport
 * @typedef {{
 *   innerWidth: number;
 *   innerHeight: number;
 *   visualViewport?: PopoverVisualViewport | null;
 *   addEventListener: (type: string, listener: () => void) => void;
 *   removeEventListener?: (type: string, listener: () => void) => void;
 * }} PopoverViewport
 */

/**
 * @param {FocusContainer | null | undefined} el
 * @param {PopoverActivation | null} [activation]
 */
export function focusPopover(el, activation) {
  const detail = activation?.detail ?? 0;
  const isTouch = activation?.pointerType === 'touch' || activation?.sourceCapabilities?.firesTouchEvents === true;
  if (!el || (detail > 0 && isTouch)) {
    return;
  }
  const first =
    el.querySelector('input[data-pop-q]') ??
    el.querySelector('button.mi[aria-checked="true"], .mi input[type="checkbox"]:checked') ??
    el.querySelector('button.mi, .mi input, .valbtn, button, input');
  first?.focus({ preventScroll: true });
}

/**
 * @param {PopoverElement} el
 * @param {PopoverAnchor} anchor
 * @param {PopoverViewport} viewport
 */
export function positionPopover(el, anchor, viewport) {
  const visual = viewport.visualViewport;
  const top = (visual?.offsetTop ?? 0) + 8;
  const height = visual?.height ?? viewport.innerHeight;
  const bottom = top + height - 16;
  el.style.setProperty('--pop-available-height', `${Math.max(0, height - 16)}px`);
  const { offsetWidth: w, offsetHeight: h } = el;
  let { x, y } = anchor;
  if (x + w > viewport.innerWidth - 8) {
    x = Math.max(8, (anchor.right === true ? x : x + (anchor.w ?? 0)) - w);
  }
  if (y + h > bottom) {
    y = (anchor.top !== null && anchor.top !== undefined ? anchor.top - 4 : y) - h;
  }
  y = Math.max(top, Math.min(y, bottom - h));
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
}

/**
 * @param {PopoverViewport} viewport
 * @param {{ place: () => void; close: () => void }} handlers
 * @returns {() => void}
 */
export function watchPopoverViewport(viewport, { place, close }) {
  let lastWidth = viewport.innerWidth;
  let disposed = false;
  const visual = viewport.visualViewport;
  const onPlace = () => {
    if (disposed) {
      return;
    }
    place();
  };
  const onResize = () => {
    if (disposed) {
      return;
    }
    const widthChanged = Math.abs(viewport.innerWidth - lastWidth) > 1;
    lastWidth = viewport.innerWidth;
    if (widthChanged) {
      close();
    } else {
      place();
    }
  };
  viewport.addEventListener('resize', onResize);
  visual?.addEventListener('resize', onPlace);
  visual?.addEventListener('scroll', onPlace);
  return () => {
    if (disposed) {
      return;
    }
    disposed = true;
    viewport.removeEventListener?.('resize', onResize);
    visual?.removeEventListener?.('resize', onPlace);
    visual?.removeEventListener?.('scroll', onPlace);
  };
}
