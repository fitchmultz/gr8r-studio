import { getSelectListTheme } from '@earendil-works/pi-coding-agent';
import { Container, matchesKey, ScrollView, SelectList, Text, TruncatedText, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';

/**
 * @typedef {import('@earendil-works/pi-coding-agent').ExtensionContext} ExtensionContext
 * @typedef {import('@earendil-works/pi-coding-agent').Theme} Theme
 * @typedef {import('@earendil-works/pi-tui').Component} Component
 * @typedef {import('@earendil-works/pi-tui').KeybindingsManager} KeybindingsManager
 * @typedef {import('@earendil-works/pi-tui').OverlayOptions} OverlayOptions
 * @typedef {import('@earendil-works/pi-tui').TUI} TUI
 * @typedef {import('@earendil-works/pi-tui').TuiMouseEvent} TuiMouseEvent
 * @typedef {(tui: TUI, theme: Theme, keybindings: KeybindingsManager, done: (result: string | undefined) => void) => Component & { dispose?(): void }} TaskViewFactory
 * @typedef {Pick<ExtensionContext, 'mode'> & {
 *   ui: {
 *     select: (title: string, options: string[]) => Promise<string | undefined>;
 *     custom: (factory: TaskViewFactory, options?: { overlay?: boolean; overlayOptions?: OverlayOptions }) => Promise<string | undefined>;
 *   };
 * }} TaskViewContext
 * @typedef {'confirm' | 'cancel' | 'up' | 'down' | 'pageUp' | 'pageDown'} SelectKeyAction
 */

const overlay = { overlay: true, overlayOptions: { width: /** @type {const} */ ('100%'), margin: { top: 1, bottom: 1 } } };

/**
 * @param {KeybindingsManager} bindings
 * @param {SelectKeyAction} selectAction
 * @returns {string}
 */
const key = (bindings, selectAction) => bindings.getKeys(`tui.select.${selectAction}`)[0] ?? '';

/**
 * @param {KeybindingsManager} bindings
 * @param {SelectKeyAction} first
 * @param {SelectKeyAction} second
 * @returns {string}
 */
const keyPair = (bindings, first, second) => [key(bindings, first), key(bindings, second)].filter(part => part !== '').join('/');

/**
 * @param {Theme} theme
 * @param {number} width
 * @param {string[]} lines
 * @returns {string[]}
 */
const panel = (theme, width, lines) => lines.map(line => theme.bg('customMessageBg', truncateToWidth(line, width, '…', true)));

/**
 * Fit whole footer segments into width without cutting a key name in half.
 * @param {number} width
 * @param {readonly string[]} segments
 * @returns {string}
 */
function fitSegments(width, segments) {
  let line = '';
  for (const segment of segments) {
    const next = line === '' ? segment : `${line} · ${segment}`;
    if (visibleWidth(next) <= width) {
      line = next;
    }
  }
  return line;
}

/**
 * @param {TaskViewContext} ctx
 * @param {string} title
 * @param {string[]} items
 * @param {string | undefined} previous
 * @returns {Promise<string | undefined>}
 */
export function chooseTask(ctx, title, items, previous) {
  if (ctx.mode !== 'tui') {
    return ctx.ui.select(title, items);
  }
  return ctx.ui.custom((tui, theme, bindings, done) => {
    const choices = items.map(label => ({ label, value: label }));
    const maxVisible = () => Math.max(1, Math.min(10, tui.terminal.rows - 5));
    let visibleRows = maxVisible();
    /** @param {string | undefined} selected */
    const createList = selected => {
      const next = new SelectList(choices, visibleRows, getSelectListTheme(), {
        truncatePrimary: ({ text, maxWidth }) => truncateToWidth(text, maxWidth),
      });
      next.setSelectedIndex(selected === undefined ? 0 : items.indexOf(selected));
      next.onSelect = item => done(item.value);
      next.onCancel = () => done(undefined);
      return next;
    };
    let list = createList(previous);
    const heading = new TruncatedText(theme.fg('accent', theme.bold(title)), 1);
    const hintSegments = [
      `${key(bindings, 'confirm')} open`,
      `${key(bindings, 'cancel')} close`,
      `${keyPair(bindings, 'up', 'down')} move`,
      `${keyPair(bindings, 'pageUp', 'pageDown')} page`,
    ];
    return {
      capturesViewportInput: true,
      invalidate: () => list.invalidate(),
      render: width => {
        const rows = maxVisible();
        if (rows !== visibleRows) {
          visibleRows = rows;
          list = createList(list.getSelectedItem()?.value);
        }
        const hint = fitSegments(Math.max(0, width - 2), hintSegments);
        const hintLines = hint === '' ? [] : [theme.fg('muted', ` ${hint}`)];
        return panel(theme, width, [...heading.render(width), ...list.render(width), ...hintLines]);
      },
      handleInput(data) {
        list.handleInput(data);
        tui.requestRender();
      },
      handleMouse: event => list.handleMouse({ ...event, y: event.y - 1 }),
    };
  }, overlay);
}

/**
 * @param {TaskViewContext} ctx
 * @param {string} text
 * @param {boolean} fromList
 * @returns {Promise<string | undefined>}
 */
export function showTask(ctx, text, fromList) {
  const action = fromList ? 'back' : 'close';
  if (ctx.mode !== 'tui') {
    return ctx.ui.select(text, [action]);
  }
  return ctx.ui.custom((tui, theme, bindings, done) => {
    const [heading = '', ...body] = text.split('\n');
    const content = new Container();
    content.addChild(new Text(body.join('\n'), 1, 0));
    const view = new ScrollView(content);
    const headingText = new TruncatedText(theme.fg('accent', theme.bold(heading)), 1);
    const dismiss = `${key(bindings, 'cancel')}/${key(bindings, 'confirm')}/q ${action}`;
    const scrollSegments = [`${keyPair(bindings, 'up', 'down')} scroll`, `${keyPair(bindings, 'pageUp', 'pageDown')} page`, 'Home/End top/bottom'];
    return {
      capturesViewportInput: true,
      invalidate: () => content.invalidate(),
      render(width) {
        const lines = view.render(width);
        view.updateLayout(lines.length, Math.max(1, tui.terminal.rows - 4), () => tui.requestRender());
        const start = view.scrollTop;
        const visible = lines.slice(start, start + view.viewportHeight);
        const position = `${start + 1}-${start + visible.length}/${lines.length}`;
        const footerWidth = Math.max(0, width - 1);
        const close = visibleWidth(dismiss) > footerWidth ? `q ${action}` : dismiss;
        const footer = fitSegments(footerWidth, lines.length > visible.length ? [close, position, ...scrollSegments] : [close]);
        const footerLines = footer === '' ? [] : [theme.fg('muted', ` ${footer}`)];
        return panel(theme, width, [...headingText.render(width), ...visible, ...footerLines]);
      },
      handleInput(data) {
        /** @param {SelectKeyAction} selectAction */
        const matches = selectAction => bindings.matches(data, `tui.select.${selectAction}`);
        if (matches('cancel') || matches('confirm') || matchesKey(data, 'q')) {
          done(undefined);
          return;
        }
        if (matchesKey(data, 'home') || bindings.matches(data, 'tui.altScreen.top')) {
          view.scrollToStart();
        } else if (matchesKey(data, 'end') || bindings.matches(data, 'tui.altScreen.bottom')) {
          view.scrollToEnd();
        } else if (matches('up')) {
          view.scrollBy(-1);
        } else if (matches('down')) {
          view.scrollBy(1);
        } else if (matches('pageUp')) {
          view.scrollBy(-view.viewportHeight);
        } else if (matches('pageDown')) {
          view.scrollBy(view.viewportHeight);
        }
      },
      handleMouse(event) {
        if (event.type === 'wheel' && event.wheelDelta !== undefined && event.wheelDelta !== 0) {
          return { handled: true, render: view.scrollBy(event.wheelDelta) !== event.wheelDelta };
        }
        return;
      },
    };
  }, overlay);
}
