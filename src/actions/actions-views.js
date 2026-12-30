import { hasText, nonEmpty, nonZero } from '../core/domain/base.js';
import { topModal, ui, taskView } from './actions-state.js';
import { addD, iso, uid } from '../core/utils.js';
import { PRIOS, VIEW_FILTER_FIELD_KEYS, VIEW_GROUP_LABELS, VIEW_MODES, VIEW_SORT_LABELS } from '../core/constants.js';
import { D, S, calendarDate, captureUndo, captureTaskRemoval, save, saveViewState, task } from '../core/store.js';
import { applyTaskPatch } from '../core/domain/edit-task.js';
import { manualColumn } from '../views/board.js';
import { mutate, toast } from '../ui/toast.js';
import { go, render } from '../shell/render.js';
import { openModal } from '../overlays/modals.js';
import { acceptModal, confirmDlg, element, input, isId, isKey, projectFromKey, renderUndo } from './actions-utils.js';
import { applyPatch, deleteTasks, startComposer } from './actions-tasks.js';
/** @import { ActionTarget } from './actions-state.js' */
/** @import { WorkspaceTask } from '../../types/fork-domain.js' */

const toggleIdle = () => {
  S.views['sidebar'] ??= {};
  const sidebar = S.views['sidebar'];
  sidebar['idleOpen'] = sidebar['idleOpen'] !== true;
  saveViewState();
  render();
};
/** @param {HTMLInputElement | HTMLSelectElement} el */
const missionFilter = el => {
  const key = el.dataset['k'];
  if (!isKey(['actAgent', 'actProject', 'shipAgent', 'shipProject', 'shipQ'], key)) {
    return;
  }
  ui[key] = el.value;
  render();
};

/** @param {string | undefined} key */
function visibleListIds(key) {
  if (!hasText(key)) {
    return [];
  }
  return Array.from(document.querySelectorAll(`[data-task-row][data-lkey="${CSS.escape(key)}"]`))
    .map(row => row.getAttribute('data-task-row'))
    .filter(id => id !== null);
}
/** @param {string | undefined} key */
function selectedListIds(key) {
  return visibleListIds(key).filter(id => ui.sel.has(id));
}
/** @param {ActionTarget} el */
const selRow = el => {
  const id = el.dataset['id'];
  if (!hasText(id)) {
    return;
  }
  if (!ui.sel.delete(id)) {
    ui.sel.add(id);
  }
  render();
};
/** @param {ActionTarget} el */
const selAll = el => {
  const ids = visibleListIds(el.dataset['key']);
  const all = ids.every(i => ui.sel.has(i));
  for (const id of ids) {
    if (all) {
      ui.sel.delete(id);
    } else {
      ui.sel.add(id);
    }
  }
  render();
};
const clearSel = () => {
  ui.sel.clear();
  render();
};
/** @param {ActionTarget} el */
const bulkSet = el => {
  const { f, v } = el.dataset;
  if (!isKey(['status', 'priority', 'assignee'], f) || v === undefined) {
    return;
  }
  const tasks = selectedListIds(ui.pop?.key)
    .map(task)
    .filter(t => t !== undefined);
  ui.pop = null;
  if (tasks.length === 0) {
    render();
    return;
  }
  if (
    mutate(() => {
      for (const t of tasks) {
        applyPatch(t, { [f]: nonEmpty(v) ?? null });
      }
    })
  ) {
    toast(`Updated ${tasks.length} task${tasks.length > 1 ? 's' : ''}`);
  }
};
/** @param {ActionTarget} el */
const bulkDelete = el => {
  const ids = selectedListIds(el.dataset['key']);
  if (ids.length === 0) {
    render();
    return;
  }
  confirmDlg({
    title: `Delete ${ids.length} task${ids.length > 1 ? 's' : ''}?`,
    body: 'The selected tasks, their subtasks, and comments will be permanently deleted.',
    ok: `Delete ${ids.length} task${ids.length > 1 ? 's' : ''}`,
    danger: true,
    run: () => {
      const finish = captureTaskRemoval(ids);
      if (mutate(() => deleteTasks(ids))) {
        toast(`Deleted ${ids.length} tasks`, { action: 'Undo', onAction: renderUndo(finish()) });
      }
    },
  });
};

/** @param {{ dataset: DOMStringMap }} el */
function actionView(el) {
  const key = el.dataset['key'];
  return hasText(key) && !Object.hasOwn(Object.prototype, key) && key !== 'prototype' ? taskView(key) : undefined;
}

/** @param {{ dataset: DOMStringMap }} el */
function actionFilter(el) {
  return actionView(el)?.filters[Number(el.dataset['i'])];
}

/** @param {ActionTarget} el */
const sortBy = el => {
  const v = actionView(el);
  const f = el.dataset['f'];
  if (!v || !hasText(f) || (ui.justResized ?? false) || !Object.hasOwn(VIEW_SORT_LABELS, f)) {
    return;
  }
  v.sort = v.sort.f === f ? { f, dir: -v.sort.dir } : { f, dir: 1 };
  saveViewState();
  render();
};
/** @param {ActionTarget} el */
const setSort = el => {
  const v = actionView(el);
  const f = el.dataset['v'];
  if (!v || !hasText(f) || !Object.hasOwn(VIEW_SORT_LABELS, f)) {
    return;
  }
  v.sort = { f, dir: nonZero(v.sort.dir) ?? 1 };
  ui.pop = null;
  saveViewState();
  render();
};
/** @param {ActionTarget} el */
const setSortDir = el => {
  const v = actionView(el);
  const dir = Number(el.dataset['v']);
  if (!v || (dir !== 1 && dir !== -1)) {
    return;
  }
  v.sort.dir = dir;
  saveViewState();
  render();
};
/** @param {ActionTarget} el */
const setGroup = el => {
  const v = actionView(el);
  const group = el.dataset['v'];
  if (!v || !hasText(group) || !Object.hasOwn(VIEW_GROUP_LABELS, group)) {
    return;
  }
  v.group = group;
  ui.pop = null;
  saveViewState();
  render();
};
/** @param {HTMLElement} el */
const toggleGroup = el => {
  const key = el.dataset['gk'];
  if (hasText(key)) {
    ui.collapsedGroups[key] = el.getAttribute('aria-expanded') === 'true';
    render();
  }
};
/** @param {ActionTarget} el */
const setViewMode = el => {
  const v = actionView(el);
  const mode = el.dataset['v'];
  if (!v || !isKey(VIEW_MODES, mode)) {
    return;
  }
  v.mode = mode;
  saveViewState();
  render();
};
/** @param {ActionTarget} el */
const toggleCol2 = el => {
  const v = actionView(el);
  const column = el.dataset['v'];
  if (!v || !hasText(column)) {
    return;
  }
  v.hidden = v.hidden.includes(column) ? v.hidden.filter(x => x !== column) : [...v.hidden, column];
  saveViewState();
  render();
};
/** @param {ActionTarget} el */
const resetCols = el => {
  const v = actionView(el);
  if (!v) {
    return;
  }
  v.colW = {};
  ui.pop = null;
  saveViewState();
  render();
};
/** @param {HTMLInputElement} el */
const viewQ = el => {
  const v = actionView(el);
  if (v) {
    v.q = el.value;
    render();
  }
};
/** @param {HTMLElement} el */
const addFilter = el => {
  const v = actionView(el);
  const field = el.dataset['f'];
  if (!v || !isKey(VIEW_FILTER_FIELD_KEYS, field)) {
    return;
  }
  v.filters.push({ f: field, op: 'is', v: [] });
  if (ui.pop?.type === 'filter') {
    ui.pop.edit = v.filters.length - 1;
  } else {
    const r = el.getBoundingClientRect();
    ui.pop = { type: 'filter', key: el.dataset['key'], x: r.left, y: r.bottom + 4, edit: v.filters.length - 1 };
  }
  saveViewState();
  render();
};
/** @param {ActionTarget} el */
const fEdit = el => {
  const i = Number(el.dataset['i']);
  if (ui.pop && Number.isInteger(i)) {
    ui.pop.edit = ui.pop.edit === i ? null : i;
    render();
  }
};
/** @param {ActionTarget} el */
const fToggleVal = el => {
  const f = actionFilter(el);
  const value = el.dataset['v'];
  if (!f || value === undefined) {
    return;
  }
  f.v = f.v.includes(value) ? f.v.filter(y => y !== value) : [...f.v, value];
  saveViewState();
  render();
};
/** @param {ActionTarget} el */
const rmFilter = el => {
  const v = actionView(el);
  const index = Number(el.dataset['i']);
  if (!v?.filters[index]) {
    return;
  }
  v.filters.splice(index, 1);
  if (ui.pop?.type === 'fvals') {
    ui.pop = null;
  }
  if (ui.pop?.type === 'filter') {
    ui.pop.edit = null;
  }
  saveViewState();
  render();
};
/** @param {ActionTarget} el */
const clearFilters = el => {
  const v = actionView(el);
  if (!v) {
    return;
  }
  v.filters = [];
  v.q = '';
  ui.pop = null;
  saveViewState();
  render();
};
/** @param {HTMLSelectElement} el */
const fField = el => {
  const f = actionFilter(el);
  if (!f || !VIEW_FILTER_FIELD_KEYS.includes(el.value)) {
    return;
  }
  f.f = el.value;
  f.v = [];
  if (ui.pop) {
    ui.pop.edit = Number(el.dataset['i']);
  }
  saveViewState();
  render();
};
/** @param {HTMLSelectElement} el */
const fOp = el => {
  const f = actionFilter(el);
  if (f && (el.value === 'is' || el.value === 'not')) {
    f.op = el.value;
    saveViewState();
    render();
  }
};
/** @param {ActionTarget} el */
const saveView = el => {
  const { id, layout } = el.dataset;
  if (!hasText(id)) {
    return;
  }
  const key = nonEmpty(el.dataset['key']) ?? 'p:' + id;
  openModal({ type: 'saveView', pid: id, key, layout: nonEmpty(layout) ?? 'list', nf: taskView(key).filters.length });
};
const saveViewSubmit = () => {
  const m = topModal();
  if (m?.type !== 'saveView' || !hasText(m.pid)) {
    return;
  }
  const name = nonEmpty(input('#sv-name')?.value.trim()) ?? 'Untitled view';
  const type = nonEmpty(input('#sv-type')?.value) ?? 'list';
  const sourceKey = nonEmpty(m.key) ?? 'p:' + m.pid;
  const sv = { id: uid('v'), project: m.pid, name, type, filters: structuredClone(taskView(sourceKey).filters) };
  D().savedViews.push(sv);
  save();
  acceptModal(m);
  go('project', { id: m.pid, tab: 'v:' + sv.id }, { tab: true });
  toast(`Saved view “${name}”`);
};
/** @param {HTMLSelectElement} el */
const saveViewLayout = el => {
  const m = topModal();
  if (m?.type === 'saveView') {
    m.layout = el.value;
  }
};
/** @param {ActionTarget} el */
const renameView = el => {
  const vid = el.dataset['id'];
  const v = D().savedViews.find(x => x.id === vid);
  if (!v) {
    return;
  }
  openModal({
    type: 'prompt',
    title: 'Rename view',
    label: 'View name',
    value: v.name,
    run: /** @param {string} val */ val => {
      const name = val.trim();
      if (name === '') {
        return 'Enter a view name';
      }
      const cur = D().savedViews.find(x => x.id === vid);
      if (!cur) {
        return 'This view no longer exists.';
      }
      if (name !== cur.name) {
        cur.name = name;
        save();
      }
      return true;
    },
  });
};
/** @param {ActionTarget} el */
const delView = el => {
  const v = D().savedViews.find(x => x.id === el.dataset['id']);
  if (!v) {
    return;
  }
  ui.pop = null;
  const finish = captureUndo({ savedViews: isId(v.id) });
  D().savedViews = D().savedViews.filter(x => x !== v);
  save();
  if (ui.route === 'project' && ui.params.id === v.project && ui.params.tab === 'v:' + v.id) {
    go('project', { id: v.project, tab: 'list' }, { tab: true });
  } else {
    render();
  }
  toast(`Deleted view “${v.name}”`, { action: 'Undo', onAction: renderUndo(finish()) });
};

/* Board column menu */
/** @param {ActionTarget} el */
const toggleCol = el => {
  const key = el.dataset['ck'];
  if (hasText(key)) {
    const collapsed = Object.hasOwn(ui.collapsedCols, key) ? ui.collapsedCols[key] : (el.classList?.contains('collapsed') ?? false);
    ui.collapsedCols[key] = collapsed !== true;
    render();
  }
};
/** @param {ActionTarget} el */
const colCollapse = el => {
  const key = ui.pop?.key;
  const id = el.dataset['id'];
  if (hasText(key) && hasText(id)) {
    ui.collapsedCols[`${key}:${id}`] = true;
    ui.pop = null;
    render();
  }
};
/** @param {ActionTarget} el */
const colAdd = el => {
  const key = ui.pop?.key;
  const id = el.dataset['id'];
  if (!hasText(key) || !hasText(id)) {
    return;
  }
  const project = projectFromKey(key);
  ui.pop = null;
  startComposer({ dataset: { ctx: key, group: id, gb: JSON.stringify({ status: id, ...(hasText(project) ? { project } : {}) }) } });
};
/** @param {string | undefined} key @param {string | undefined} status @returns {WorkspaceTask[]} */
export function colTasks(key, status) {
  if (!hasText(key) || !hasText(status)) {
    return [];
  }
  return Array.from(document.querySelectorAll(`[data-key="${CSS.escape(key)}"][data-drop-col="${CSS.escape(status)}"] [data-drag-card]`))
    .map(card => task(card.getAttribute('data-drag-card')))
    .filter(t => t !== undefined);
}
/** @param {ActionTarget} el */
const colDoneAll = el => {
  const tasks = colTasks(ui.pop?.key, el.dataset['id']);
  ui.pop = null;
  if (tasks.length === 0) {
    render();
    return;
  }
  const ids = new Set(tasks.map(t => t.id));
  const finish = captureUndo({ tasks: t => ids.has(t.id) }, ['tasks']);
  if (
    mutate(() => {
      for (const t of tasks) {
        applyPatch(t, { status: 'done' });
      }
    })
  ) {
    toast(`Marked ${tasks.length} tasks as done`, { action: 'Undo', onAction: renderUndo(finish()) });
  }
};
/** @param {ActionTarget} [el] */
const colArchive = el => {
  const colId = nonEmpty(el?.dataset['id']) ?? 'done';
  const tasks = colTasks(ui.pop?.key, colId);
  ui.pop = null;
  if (tasks.length === 0) {
    render();
    return;
  }
  const ids = new Set(tasks.map(t => t.id));
  const finish = captureUndo({
    tasks: t => {
      if (ids.has(t.id)) {
        return true;
      }
      return ((hasText(t.parent) && ids.has(t.parent)) || t.deps.some(d => ids.has(d))) && ['parent', 'deps'];
    },
  });
  if (
    mutate(() => {
      for (const t of tasks) {
        applyTaskPatch(D(), t, { archived: true }, { by: D().me });
      }
    })
  ) {
    toast(`Archived ${tasks.length} ${colId === 'canceled' ? 'canceled' : 'completed'} tasks`, { action: 'Undo', onAction: renderUndo(finish()) });
  }
};
/** @param {WorkspaceTask} t */
function priorityWeight(t) {
  return PRIOS.find(priority => priority.id === t.priority)?.w ?? 0;
}
/** @param {ActionTarget} el */
const colSortPrio = el => {
  const key = ui.pop?.key;
  const id = el.dataset['id'];
  const tasks = hasText(key) && hasText(id) && manualColumn(key, id) ? colTasks(key, id) : [];
  ui.pop = null;
  if (tasks.length === 0) {
    render();
    return;
  }
  const orders = tasks.map(t => t.order);
  tasks.sort((a, b) => priorityWeight(b) - priorityWeight(a));
  mutate(() => {
    for (const [i, t] of tasks.entries()) {
      const order = orders[i];
      if (order === undefined) {
        delete t.order;
      } else {
        t.order = order;
      }
    }
  });
};

/* Calendar & timeline */
/** @param {ActionTarget} el */
const calNav = el => {
  const d = Number(el.dataset['d']);
  const cur = calendarDate();
  if (d === 0) {
    ui.calDate = null;
  } else {
    ui.calDate = ui.calMode === 'month' ? iso(new Date(cur.getFullYear(), cur.getMonth() + d, 1)) : iso(addD(cur, d * 7));
  }
  render();
};
const tlToday = () => {
  const r = element('#tl-right');
  const today = element('.tl')?.dataset['tlToday'];
  if (r && today !== undefined) {
    r.scrollTo({ left: Math.max(0, Number(today) - 160), behavior: 'smooth' });
  }
};
/** @param {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} el */
const tlGroup = el => {
  ui.tlGroup = el.value;
  render();
};

export const viewsActions = {
  toggleIdle,
  selRow,
  selAll,
  clearSel,
  bulkSet,
  bulkDelete,
  sortBy,
  setSort,
  setSortDir,
  setGroup,
  toggleGroup,
  setViewMode,
  toggleCol2,
  resetCols,
  addFilter,
  fEdit,
  fToggleVal,
  rmFilter,
  clearFilters,
  saveView,
  saveViewSubmit,
  renameView,
  delView,
  toggleCol,
  colCollapse,
  colAdd,
  colDoneAll,
  colArchive,
  colSortPrio,
  calNav,
  tlToday,
};

export const viewsInputs = { missionFilter, viewQ, fField, fOp, saveViewLayout, tlGroup };
