import { isPlainObject } from '../core/domain/base.js';
import { S } from '../core/store.js';
import { viewOf } from '../shell/view-engine.js';

/** @import { ViewFilter } from '../../types/fork-domain.js' */
/** @import { ActionModal } from '../../types/workspace-ui.js' */

/** @typedef {DOMStringMap & Partial<Record<'aid' | 'assignee' | 'autosize' | 'cid' | 'ck' | 'ctx' | 'd' | 'demo' | 'due' | 'e' | 'f' | 'fid' | 'field' | 'gb' | 'gk' | 'group' | 'i' | 'id' | 'k' | 'key' | 'layout' | 'name' | 'parent' | 'pid' | 'pop' | 'project' | 'q' | 'r' | 'sec' | 'sid' | 'st' | 'tab' | 'task' | 'text' | 'tid' | 'v' | 'vid', string>>} ActionDataset */
/** @typedef {{ dataset: ActionDataset; classList?: DOMTokenList }} ActionTarget */
/** @typedef {{ filters: ViewFilter[]; sort: { f: string; dir: number }; mode?: string; group: string; q: string; hidden: string[]; colW: Record<string, number> }} ActionView */

export const ui = S.ui;

/** @param {unknown} value @returns {value is string[]} */
function isStringList(value) {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

/** @param {unknown} value @returns {value is ViewFilter} */
function isViewFilter(value) {
  return isPlainObject(value) && typeof value['f'] === 'string' && (value['op'] === 'is' || value['op'] === 'not') && isStringList(value['v']);
}

/** @param {unknown} value @returns {value is ActionView} */
function isActionView(value) {
  if (!isPlainObject(value)) {
    return false;
  }
  const { filters, sort, mode, group, q, hidden, colW } = value;
  return (
    Array.isArray(filters) &&
    filters.every(isViewFilter) &&
    isPlainObject(sort) &&
    typeof sort['f'] === 'string' &&
    typeof sort['dir'] === 'number' &&
    (mode === undefined || typeof mode === 'string') &&
    typeof group === 'string' &&
    typeof q === 'string' &&
    isStringList(hidden) &&
    isPlainObject(colW) &&
    Object.values(colW).every(width => typeof width === 'number')
  );
}

/** @param {string} key @returns {ActionView} */
export function taskView(key) {
  const view = viewOf(key);
  if (isActionView(view)) {
    return view;
  }
  // Older local views may omit fields that viewOf normally supplies on creation.
  const { sort, filters, hidden, group, q, mode, colW } = view;
  if (typeof mode !== 'string') {
    delete view['mode'];
  }
  return Object.assign(view, {
    filters: Array.isArray(filters) ? filters.filter(isViewFilter) : [],
    sort:
      isPlainObject(sort) && typeof sort['f'] === 'string' && typeof sort['dir'] === 'number'
        ? { f: sort['f'], dir: sort['dir'] }
        : { f: key === 'mytasks' ? 'due' : 'manual', dir: 1 },
    group: typeof group === 'string' ? group : 'status',
    q: typeof q === 'string' ? q : '',
    hidden: isStringList(hidden) ? hidden : ['start', 'created', 'deps'],
    colW: isPlainObject(colW) ? readColumnWidths(colW) : {},
  });
}

/** @param {Record<string, unknown>} widths @returns {Record<string, number>} */
function readColumnWidths(widths) {
  return Object.fromEntries(Object.entries(widths).flatMap(([key, width]) => (typeof width === 'number' ? [[key, width]] : [])));
}

/** @returns {ActionModal | undefined} */
export function topModal() {
  return ui.modals.at(-1);
}

/** @param {unknown} filters @param {string} field @param {string} id */
export function containsViewFilter(filters, field, id) {
  return (
    Array.isArray(filters) &&
    filters.some(
      /** @param {unknown} filter */
      filter =>
        filter !== null &&
        typeof filter === 'object' &&
        'f' in filter &&
        filter.f === field &&
        'v' in filter &&
        Array.isArray(filter.v) &&
        filter.v.includes(id),
    )
  );
}

/** @param {string} field @param {string} id */
export function captureLocalViewFilters(field, id) {
  const previous = Object.entries(S.views).flatMap(([key, view]) =>
    containsViewFilter(view['filters'], field, id) ? [{ key, before: structuredClone(view['filters']) }] : [],
  );
  return () => {
    const expected = previous.map(({ key, before }) => ({ key, before, after: JSON.stringify(S.views[key]?.['filters']) }));
    return () => {
      const views = new Map(Object.entries(S.views));
      for (const { key, before, after } of expected) {
        const view = views.get(key);
        if (view !== undefined && JSON.stringify(view['filters']) === after) {
          view['filters'] = before;
        }
      }
    };
  };
}
