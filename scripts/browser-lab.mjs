import assert from 'node:assert/strict';
import { AxeBuilder } from '@axe-core/playwright';
import { chromium } from 'playwright-core';
import { preview } from 'vite';

/** @typedef {import('playwright-core').Page} Page */
/** @typedef {import('playwright-core').Locator} Locator */
/** @typedef {(state: string) => Promise<void>} Inspect */

const WCAG_AA = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa'];
// Apply web.dev's good thresholds to this scripted lab journey, not to field percentiles.
const GOOD_INTERACTION_MS = 200;
const GOOD_CLS = 0.1;
const EVENT_TIMING_MIN_MS = 16;
const VIEWPORTS = [
  { width: 1280, height: 800 },
  { width: 320, height: 700 }, // WCAG 1.4.10 reflow width.
];
const TASK_NAME = 'Write and review the workspace release notes before publishing the next standalone release';
const DESCRIPTION = 'Confirm the release notes cover the standalone workspace and its local task storage.';

/** @param {Page} page @param {string} url */
async function openWorkspace(page, url) {
  const response = await page.goto(url, { waitUntil: 'domcontentloaded' });
  assert(response?.ok() === true, `Standalone build failed to load: ${response?.status() ?? 'no response'}`);
}

/** @param {Page} page @param {number} durationThreshold */
function observePerformance(page, durationThreshold) {
  return page.evaluateHandle(threshold => {
    /** @type {PerformanceEventTiming[]} */
    const inputs = [];
    /** @type {{ startTime: number, value: number }[]} */
    const shifts = [];
    const types = ['event', 'first-input', 'layout-shift'];
    for (const type of types) {
      if (!globalThis.PerformanceObserver.supportedEntryTypes.includes(type)) {
        throw new Error(`Chrome does not support ${type} measurement`);
      }
    }
    /** @param {PerformanceEntry[]} entries */
    const collect = entries => {
      for (const entry of entries) {
        if (entry instanceof globalThis.PerformanceEventTiming && (entry.entryType === 'first-input' || entry.interactionId !== 0)) {
          inputs.push(entry);
        }
        if (
          entry.entryType === 'layout-shift' &&
          'value' in entry &&
          typeof entry.value === 'number' &&
          'hadRecentInput' in entry &&
          entry.hadRecentInput === false
        ) {
          shifts.push({ startTime: entry.startTime, value: entry.value });
        }
      }
    };
    const observer = new globalThis.PerformanceObserver(list => collect(list.getEntries()));
    /** @type {PerformanceObserverInit & { durationThreshold: number }} */
    const eventOptions = { type: 'event', buffered: true, durationThreshold: threshold };
    observer.observe(eventOptions);
    observer.observe({ type: 'first-input', buffered: true });
    observer.observe({ type: 'layout-shift', buffered: true });
    return {
      async finish() {
        // Give the last interaction a paint and then flush any undelivered entries.
        await new Promise(resolve => {
          globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve));
        });
        collect(observer.takeRecords());
        observer.disconnect();
        const longest = inputs.reduce((max, entry) => Math.max(max, entry.duration), 0);
        return { longest, firstInputObserved: inputs.some(entry => entry.entryType === 'first-input'), shifts };
      },
    };
  }, durationThreshold);
}

/** @param {{startTime: number, value: number}[]} shifts */
function cumulativeLayoutShift(shifts) {
  // https://web.dev/articles/cls: maximum session, <1s between shifts, <5s across the window.
  let start = -Infinity;
  let previous = -Infinity;
  let session = 0;
  let maximum = 0;
  for (const shift of shifts.sort((a, b) => a.startTime - b.startTime)) {
    if (shift.startTime - previous >= 1000 || shift.startTime - start >= 5000) {
      session = 0;
      start = shift.startTime;
    }
    session += shift.value;
    previous = shift.startTime;
    maximum = Math.max(maximum, session);
  }
  return maximum;
}

/** @param {Locator} target @param {string} label */
async function assertKeyboardFocus(target, label) {
  const indicator = await target.evaluate(el => {
    const style = globalThis.getComputedStyle(el);
    const outline = style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0;
    const inputRing = el.matches('.input:focus') && style.boxShadow !== 'none';
    return globalThis.document.activeElement === el && el.matches(':focus-visible') && (outline || inputRing);
  });
  assert(indicator, `${label}: keyboard focus is not visibly indicated`);
}

/** @param {Page} page @param {Inspect} [inspect] */
async function createTask(page, inspect) {
  await page.getByRole('heading', { name: 'Mission Control', exact: true }).waitFor();
  await inspect?.('Mission Control');
  await page.keyboard.press('Tab');
  const skip = page.getByRole('button', { name: 'Skip to content' });
  await assertKeyboardFocus(skip, 'Skip to content');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  const opener = page.getByRole('button', { name: 'New task', exact: true });
  await assertKeyboardFocus(opener, 'New task');
  await page.keyboard.press('Enter');

  const dialog = page.getByRole('dialog', { name: 'New task' });
  const title = dialog.getByRole('textbox', { name: 'Task name' });
  await title.and(page.locator(':focus')).waitFor();
  await assertKeyboardFocus(title, 'Task name');
  await inspect?.('New task dialog');

  const description = dialog.getByRole('textbox', { name: 'Description' });
  await description.fill(DESCRIPTION);
  await page.keyboard.press('ControlOrMeta+Enter');
  await dialog.getByText('Give the task a name', { exact: true }).waitFor();
  assert.equal(await title.getAttribute('aria-invalid'), 'true', 'Missing task name was not flagged');
  const errorDescription = await title.evaluate(el =>
    el
      .getAttribute('aria-describedby')
      ?.split(/\s+/u)
      .some(id => globalThis.document.getElementById(id)?.textContent === 'Give the task a name'),
  );
  assert.equal(errorDescription, true, 'The task name field does not describe its validation error');
  assert.equal(await description.inputValue(), DESCRIPTION, 'Validation discarded the draft description');
  await assertKeyboardFocus(title, 'Invalid task name');
  await inspect?.('New task validation');

  await title.fill(TASK_NAME);
  await dialog.getByRole('button', { name: 'Create task', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  const created = page.getByRole('status').filter({ hasText: /^Created / });
  await created.getByRole('button', { name: 'Open', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: `Task: ${TASK_NAME}` });
  await drawer.getByText(DESCRIPTION, { exact: true }).waitFor();
  await inspect?.('Created task');
  return drawer;
}

/** @param {Page} page @param {string} state */
async function inspectAccessibility(page, state) {
  // Check the displayed colors, not an intermediate opacity during the entrance animation.
  await page.evaluate(async () => {
    const transitions = globalThis.document.getAnimations().filter(animation => animation.effect?.getComputedTiming().iterations !== Infinity);
    await Promise.allSettled(transitions.map(animation => animation.finished));
  });
  const { violations, incomplete, testEngine } = await new AxeBuilder({ page }).withTags(WCAG_AA).analyze();
  const findings = violations.flatMap(rule => rule.nodes.map(node => `${rule.id}: ${node.target.join(' > ')}\n${node.failureSummary ?? rule.help}`));
  const reflow = await page.evaluate(() =>
    Array.from(globalThis.document.querySelectorAll('html, #main-content, .modal-b, .drawer-b'))
      .filter(el => el.scrollWidth > el.clientWidth)
      .map(el => `Reflow: ${el.tagName}#${el.id}.${el.className} is ${el.scrollWidth}px wide in a ${el.clientWidth}px scroll area`),
  );
  console.log(
    `${state}: axe ${testEngine.version}, ${violations.length} violating rules (${findings.length} nodes), ${incomplete.length} rules with manual checks`,
  );
  findings.push(...reflow);
  return findings.map(finding => `${state}: ${finding}`);
}

/** @param {Page} page @param {string} url */
async function checkPerformance(page, url) {
  await openWorkspace(page, url);
  await using metrics = await observePerformance(page, EVENT_TIMING_MIN_MS);
  const drawer = await createTask(page);
  const { longest, firstInputObserved, shifts } = await metrics.evaluate(probe => probe.finish());
  assert(firstInputObserved, 'No trusted first input was recorded; interaction timing is unavailable');
  const cls = cumulativeLayoutShift(shifts);
  const latency = longest < EVENT_TIMING_MIN_MS ? `<${EVENT_TIMING_MIN_MS}` : String(longest);
  console.log(`Chrome lab: longest observed interaction ${latency} ms, CLS ${cls.toFixed(4)} (${shifts.length} unexpected shifts)`);
  assert(longest <= GOOD_INTERACTION_MS, `Lab interaction ${longest} ms exceeds ${GOOD_INTERACTION_MS} ms`);
  assert(cls <= GOOD_CLS, `Lab CLS ${cls} exceeds ${GOOD_CLS}`);

  await page.reload();
  await drawer.getByText(DESCRIPTION, { exact: true }).waitFor();
  assert.equal(await drawer.getByRole('textbox', { name: 'Task title' }).inputValue(), TASK_NAME);
}

const server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } });
try {
  const address = server.httpServer.address();
  assert(address !== null && typeof address === 'object', 'Vite preview did not bind to a loopback port');
  const url = `http://127.0.0.1:${address.port}/`;
  await using browser = await chromium.launch({ channel: 'chrome' });
  console.log(`Standalone browser lab: Chrome ${browser.version()}`);
  /** @type {string[]} */
  const findings = [];
  for (const viewport of VIEWPORTS) {
    const label = `${viewport.width}×${viewport.height}`;
    console.log(label);
    // Keep axe injection and scanning out of the measured page.
    await using measured = await browser.newPage({ viewport });
    await checkPerformance(measured, url);
    await using context = await browser.newContext({ viewport });
    const audited = await context.newPage();
    await openWorkspace(audited, url);
    await createTask(audited, async state => {
      findings.push(...(await inspectAccessibility(audited, `${label} ${state}`)));
    });
  }
  assert.equal(findings.length, 0, `WCAG 2.2 A/AA violations:\n${findings.join('\n')}`);
} finally {
  await server.close();
}
