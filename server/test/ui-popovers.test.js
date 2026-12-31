import test from 'node:test';
import assert from 'node:assert/strict';
import { focusPopover, positionPopover, watchPopoverViewport } from '../../src/overlays/popover-interaction.js';

await test('height-only and visual viewport resize keep the picker open and inside the visible area', () => {
  /** @type {EventTarget & { offsetTop?: number; height?: number }} */
  const visualViewport = new EventTarget();
  const viewport = Object.assign(new EventTarget(), { innerWidth: 390, innerHeight: 844, visualViewport });
  /** @type {Map<string, string>} */
  const vars = new Map();
  const style = {
    top: '',
    left: '',
    /**
     * @param {string} name
     * @param {string} value
     */
    setProperty(name, value) {
      vars.set(name, value);
    },
  };
  const pop = {
    style,
    offsetWidth: 200,
    querySelector: () => null,
    get offsetHeight() {
      return Math.min(370, parseFloat(vars.get('--pop-available-height') ?? '0'));
    },
  };
  const anchor = { x: 120, y: 520, top: 488 };
  let closed = false;
  let placements = 0;
  const place = () => {
    placements++;
    positionPopover(pop, anchor, viewport);
  };
  const stopWatching = watchPopoverViewport(viewport, {
    place,
    close: () => {
      closed = true;
    },
  });
  place();
  assert.equal(style.top, '114px');

  viewport.innerHeight = 275;
  viewport.dispatchEvent(new Event('resize'));
  assert.equal(closed, false);
  assert.equal(parseFloat(style.top) + pop.offsetHeight, 267);

  Object.assign(visualViewport, { offsetTop: 30, height: 200 });
  visualViewport.dispatchEvent(new Event('resize'));
  assert.equal(style.top, '38px');
  assert.equal(parseFloat(style.top) + pop.offsetHeight, 222);

  viewport.innerWidth = 450;
  viewport.dispatchEvent(new Event('resize'));
  assert.equal(closed, true);

  const placementsBeforeStop = placements;
  closed = false;
  stopWatching();
  stopWatching();
  viewport.innerWidth = 800;
  viewport.dispatchEvent(new Event('resize'));
  visualViewport.dispatchEvent(new Event('resize'));
  visualViewport.dispatchEvent(new Event('scroll'));
  assert.equal(placements, placementsBeforeStop);
  assert.equal(closed, false);
});
await test('stopping the picker ignores late events even on a viewport without removal support', t => {
  const visual = new EventTarget();
  const viewport = new EventTarget();
  const place = t.mock.fn();
  const stop = watchPopoverViewport(
    {
      innerWidth: 400,
      innerHeight: 800,
      addEventListener: viewport.addEventListener.bind(viewport),
      visualViewport: { addEventListener: visual.addEventListener.bind(visual) },
    },
    { place, close: place },
  );
  visual.dispatchEvent(new Event('resize'));
  assert.equal(place.mock.callCount(), 1);
  stop();
  visual.dispatchEvent(new Event('scroll'));
  viewport.dispatchEvent(new Event('resize'));
  assert.equal(place.mock.callCount(), 1);
});

await test('only touch activation skips picker search focus', () => {
  let focused = 0;
  const search = {
    /** @param {unknown} options */
    focus(options) {
      assert.deepEqual(options, { preventScroll: true });
      focused++;
    },
  };
  const pop = { querySelector: (/** @type {string} */ selector) => (selector === 'input[data-pop-q]' ? search : null) };
  focusPopover(pop, { detail: 1, pointerType: 'touch' });
  focusPopover(pop, { detail: 1, sourceCapabilities: { firesTouchEvents: true } });
  assert.equal(focused, 0);
  focusPopover(pop, { detail: 0, sourceCapabilities: { firesTouchEvents: true } });
  focusPopover(pop, { detail: 1, pointerType: 'mouse' });
  focusPopover(pop, { detail: 1, pointerType: 'pen' });
  assert.equal(focused, 3);
});
