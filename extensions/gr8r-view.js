import { getSelectListTheme } from '@earendil-works/pi-coding-agent';
import { Container, matchesKey, ScrollView, SelectList, Text, TruncatedText, truncateToWidth } from '@earendil-works/pi-tui';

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
 * @param {Theme} theme
 * @param {number} width
 * @param {string[]} lines
 * @returns {string[]}
 */
const panel = (theme, width, lines) => lines.map(line => theme.bg('customMessageBg', truncateToWidth(line, width, '…', true)));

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
    const list = new SelectList(
      items.map(label => ({ label, value: label })),
      Math.max(1, Math.min(10, tui.terminal.rows - 5)),
      getSelectListTheme(),
      { truncatePrimary: ({ text, maxWidth }) => truncateToWidth(text, maxWidth) },
    );
    list.setSelectedIndex(previous !== undefined ? items.indexOf(previous) : -1);
    list.onSelect = item => done(item.value);
    list.onCancel = () => done(undefined);
    const heading = new TruncatedText(theme.fg('accent', theme.bold(title)), 1);
    const hint = new TruncatedText(theme.fg('muted', `${key(bindings, 'confirm')} open · ${key(bindings, 'cancel')} close`), 1);
    return {
      capturesViewportInput: true,
      invalidate: () => list.invalidate(),
      render: width => panel(theme, width, [...heading.render(width), ...list.render(width), ...hint.render(width)]),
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
    content.addChild(new Text(theme.fg('accent', theme.bold(heading)), 1, 0));
    content.addChild(new Text(body.join('\n'), 1, 0));
    const view = new ScrollView(content);
    const dismiss = `${key(bindings, 'cancel')}/${key(bindings, 'confirm')}/q ${action}`;
    const scroll = `${key(bindings, 'up')}/${key(bindings, 'down')} scroll · ${key(bindings, 'pageUp')}/${key(bindings, 'pageDown')} page`;
    return {
      capturesViewportInput: true,
      invalidate: () => content.invalidate(),
      render(width) {
        const lines = view.render(width);
        view.updateLayout(lines.length, Math.max(1, tui.terminal.rows - 3), () => tui.requestRender());
        const start = view.scrollTop;
        const visible = lines.slice(start, start + view.viewportHeight);
        const position = `${start + 1}-${start + visible.length}/${lines.length}`;
        const hint = visible.length === lines.length ? dismiss : `${position} · ${dismiss} · ${scroll}`;
        return panel(theme, width, [...visible, theme.fg('muted', ` ${hint}`)]);
      },
      handleInput(data) {
        /** @param {SelectKeyAction} selectAction */
        const matches = selectAction => bindings.matches(data, `tui.select.${selectAction}`);
        if (matches('cancel') || matches('confirm') || matchesKey(data, 'q')) {
          done(undefined);
          return;
        }
        if (matches('up')) {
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
