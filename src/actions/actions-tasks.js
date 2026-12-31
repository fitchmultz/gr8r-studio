import { hasText, isPlainObject, nonEmpty } from '../core/domain/base.js';
import { ui } from './actions-state.js';
import { esc, fmtDate, uid } from '../core/utils.js';
import { isClosedStatus } from '../core/constants.js';
import { D, S, canSee, captureUndo, captureTaskRemoval, commentsOf, proj, save, task } from '../core/store.js';
import {
  addComment as domainAddComment,
  addSubtask as domainAddSubtask,
  deleteComment as domainDeleteComment,
  releaseTask as domainReleaseTask,
  removeSubtask as domainRemoveSubtask,
  toggleReaction as domainToggleReaction,
  updateSubtask as domainUpdateSubtask,
} from '../core/domain/actions.js';
import { applyTaskPatch } from '../core/domain/edit-task.js';
import { createTask as domainCreateTask, deleteTasks as domainDeleteTasks, duplicateTask as domainDuplicateTask } from '../core/domain/tasks.js';
import { formatAgentLabel, revokeAttachmentUrl } from '../ui/helpers.js';
import { mutate, toast } from '../ui/toast.js';
import { autosize, dismissDrawerInHistory, focusKey, fxSet, render, syncHashToState, tryFocus } from '../shell/render.js';
import { closeModal } from '../overlays/modals.js';
import { confirmDlg, copy, curProjectId, element, errorMessage, input, projectFromKey, isId, renderUndo } from './actions-utils.js';
import { clearTaskSpecDrafts, discardSpec, restoreSpecDraft } from './actions-spec-upload.js';
/** @import { ActionTarget } from './actions-state.js' */
/** @import { TaskInput, WorkspaceTask } from '../../types/fork-domain.js' */

/* ---------- task mutations ---------- */
/** @param {TaskInput} f @returns {WorkspaceTask} */
export function createTask(f) {
  const t = domainCreateTask(D(), f, { by: D().me, allowUntitled: true });
  fxSet({ added: t.id });
  return t;
}
/** @param {WorkspaceTask} t @param {TaskInput} patch @returns {string[]} */
export function applyPatch(t, patch) {
  const res = applyTaskPatch(D(), t, patch, { by: D().me, fmtDate });
  if (res.completed) {
    fxSet({ done: t.id });
  }
  if (res.spawned) {
    fxSet({ added: res.spawned.id });
  }
  return res.messages;
}
/** @param {string} id @param {TaskInput} patch @param {{ render?: boolean }} [opt] @returns {boolean | undefined} */
export function updateTask(id, patch, opt = {}) {
  if (id === '__form') {
    if (!ui.form) {
      return;
    }
    Object.assign(ui.form, patch);
    render();
    return;
  }
  const t = task(id);
  if (!t) {
    return;
  }
  /** @type {string[]} */
  let msgs = [];
  try {
    mutate(() => {
      msgs = applyPatch(t, patch);
    }, opt);
    for (const msg of msgs) {
      toast(msg, { kind: 'info' });
    }
    return true;
  } catch (err) {
    toast(errorMessage(err, 'Could not update task'), { kind: 'err' });
    return false;
  }
}

/* ---------- tasks ---------- */
/** @param {ActionTarget & { isConnected?: boolean }} el */
export const openTask = el => {
  const t = task(el.dataset['id']);
  if (!t) {
    return;
  }
  const id = t.id;
  const project = proj(t.project);
  if (!project || !canSee(project)) {
    toast("You don't have access to that task", { kind: 'err' });
    return;
  }
  while (ui.modals.length !== 0) {
    closeModal();
  }
  if (ui.specEdit && ui.specEdit.id !== id) {
    discardSpec(() => openTask(el));
    return;
  }
  if (el.isConnected === true && el instanceof HTMLElement && !el.closest('.drawer')) {
    ui.drawerOpener = focusKey(el);
  }
  const prevDrawer = ui.drawer;
  restoreSpecDraft(id);
  ui.drawer = id;
  ui.drawerFull = S.prefs.openTasks === 'full' || (ui.drawerFull && prevDrawer === id);
  ui.pop = null;
  ui.palette = null;
  ui.mention = null;
  ui.subOpen = null;
  ui.drawerTab = nonEmpty(ui.drawerTab) ?? 'comments';
  syncHashToState();
  render();
  const dr = element('.drawer');
  if (dr && !dr.contains(document.activeElement)) {
    dr.focus({ preventScroll: true });
  }
};
const closeDrawer = () =>
  discardSpec(() => {
    if (!dismissDrawerInHistory()) {
      render();
    }
  });

const toggleDrawerFull = () => {
  ui.drawerFull = !ui.drawerFull;
  render();
};
/** @param {ActionTarget} el */
const toggleDone = el => {
  const t = task(el.dataset['id']);
  if (!t) {
    return;
  }
  const wasClosed = isClosedStatus(t.status);
  ui.pop = null;
  const prior = hasText(t.prevStatus) && !isClosedStatus(t.prevStatus) ? t.prevStatus : 'todo';
  if (updateTask(t.id, { status: wasClosed ? prior : 'done' }) === true && !wasClosed) {
    toast(`Completed “${t.title}”`, { action: 'Undo', onAction: () => updateTask(t.id, { status: nonEmpty(t.prevStatus) ?? 'todo' }) });
  }
};
/** @param {ActionTarget} el */
const cancelTask = el => {
  const t = task(el.dataset['id']);
  if (!t || t.status === 'canceled') {
    return;
  }
  const prev = t.status;
  ui.pop = null;
  if (updateTask(t.id, { status: 'canceled' }) === true) {
    toast(`Canceled “${t.title}”`, { action: 'Undo', onAction: () => updateTask(t.id, { status: prev }) });
  }
};
/** @param {ActionTarget} el */
const releaseTaskClaim = el => {
  const t = task(el.dataset['id']);
  if (!t || !hasText(t.claimedBy)) {
    return;
  }
  const prevAgent = t.claimedBy;
  if (mutate(() => domainReleaseTask(D(), t))) {
    toast(`Released claim from ${formatAgentLabel(prevAgent)}`);
  }
};
/** @param {ActionTarget} el */
const toggleFavTask = el => {
  const t = task(el.dataset['id']);
  if (!t) {
    return;
  }
  mutate(() => {
    t.fav = !(t.fav ?? false);
  });
  ui.pop = null;
  toast((t.fav ?? false) ? 'Added to favorites' : 'Removed from favorites', { ms: 1800 });
  render();
};

/** @param {ActionTarget} el */
const dupTask = el => {
  const t = task(el.dataset['id']);
  if (!t) {
    return;
  }
  ui.pop = null;
  const n = domainDuplicateTask(D(), t, { by: D().me });
  mutate(() => fxSet({ added: n.id }));
  toast('Task duplicated', { action: 'Open', onAction: () => openTask({ dataset: { id: n.id } }) });
};
/** @param {ActionTarget} el */
const archiveTask = el => {
  const t = task(el.dataset['id']);
  if (!t) {
    return;
  }
  const finish = captureUndo({ tasks: r => r.id === t.id || ((r.parent === t.id || r.deps.includes(t.id)) && ['parent', 'deps']) });
  ui.pop = null;
  if (ui.drawer === t.id) {
    dismissDrawerInHistory();
  }
  mutate(() => {
    applyTaskPatch(D(), t, { archived: true }, { by: D().me });
  });
  toast(`Archived “${t.title}”`, { action: 'Undo', onAction: renderUndo(finish()) });
};
/** @param {ReadonlyArray<string>} ids */
export function deleteTasks(ids) {
  const set = new Set(ids);
  const fileIds = D()
    .files.filter(f => hasText(f.task) && set.has(f.task))
    .map(f => f.id);
  domainDeleteTasks(D(), [...ids]);
  clearTaskSpecDrafts(ids);
  fileIds.forEach(revokeAttachmentUrl);
  if (hasText(ui.drawer) && set.has(ui.drawer)) {
    dismissDrawerInHistory();
  }
  for (const id of ids) {
    ui.sel.delete(id);
  }
}
/** @param {ActionTarget} el */
const delTask = el => {
  const t = task(el.dataset['id']);
  if (!t) {
    return;
  }
  const run = () => {
    ui.pop = null;
    const finish = captureTaskRemoval([t.id]);
    if (mutate(() => deleteTasks([t.id]))) {
      toast(`Deleted “${t.title}”`, { action: 'Undo', onAction: renderUndo(finish()) });
    }
  };
  if (S.prefs['confirmDel'] === false && !hasText(el.dataset['demo'])) {
    run();
    return;
  }
  confirmDlg({
    title: 'Delete task?',
    body: `<b>${esc(t.title)}</b>${t.subtasks.length !== 0 ? `, its ${t.subtasks.length} subtasks,` : ''} and ${commentsOf(t.id).length} comment${commentsOf(t.id).length === 1 ? '' : 's'} will be permanently deleted.`,
    ok: 'Delete task',
    danger: true,
    run,
  });
};

/* inline composer */
/** @param {ActionTarget} el */
export const startComposer = el => {
  const ctx = el.dataset['ctx'];
  if (!hasText(ctx)) {
    return;
  }
  try {
    ui.composer = { ctx, group: el.dataset['group'], gb: composerDefaults(el.dataset['gb']) };
  } catch {
    toast('Could not open the task composer.', { kind: 'err' });
    return;
  }
  ui.pop = null;
  render();
  setTimeout(() => input('#composer-in')?.focus(), 0);
};
const cancelComposer = () => {
  ui.composer = null;
  render();
};
/** @param {string | undefined} raw @returns {TaskInput} */
function composerDefaults(raw) {
  /** @type {unknown} */
  const parsed = JSON.parse(nonEmpty(raw) ?? '{}');
  /** @type {TaskInput} */
  const defaults = {};
  if (isPlainObject(parsed)) {
    for (const key of /** @type {const} */ (['assignee', 'due', 'priority', 'project', 'status'])) {
      if (!Object.hasOwn(parsed, key)) {
        continue;
      }
      const value = parsed[key];
      if (typeof value === 'string') {
        defaults[key] = value;
      } else if (key === 'assignee' && value === null) {
        defaults.assignee = null;
      }
    }
  }
  return defaults;
}

const commitComposer = () => {
  const c = ui.composer;
  if (!c) {
    return;
  }
  const title = input('#composer-in')?.value.trim();
  if (!hasText(title)) {
    cancelComposer();
    return;
  }
  const project = c.gb.project ?? projectFromKey(c.ctx) ?? curProjectId();
  try {
    const created = createTask({ ...c.gb, title, ...(project !== null ? { project } : {}), ...(c.ctx === 'mytasks' ? { assignee: D().me } : {}) });
    save();
    render();
    const name = proj(created.project)?.name;
    toast(`Created ${created.key}${hasText(name) ? ` in ${name}` : ''}${hasText(created.due) ? `, due ${fmtDate(created.due)}` : ''}`, { ms: 2000 });
    setTimeout(() => input('#composer-in')?.focus(), 0);
  } catch (error) {
    toast(errorMessage(error, 'Could not create task'), { kind: 'err' });
  }
};
/** @param {HTMLElement} el */
const editCell = el => {
  const id = el.dataset['id'];
  const f = el.dataset['f'];
  if (!hasText(id) || (f !== 'title' && f !== 'estimate')) {
    return;
  }
  if (hasText(ui.drawer)) {
    dismissDrawerInHistory();
  }
  ui.editCell = { id, f, opener: focusKey(el) };
  render();
  /** @type {HTMLInputElement | null} */
  const editor = document.querySelector('#edit-cell');
  editor?.focus();
  editor?.select();
};
/** @param {HTMLInputElement} el @param {'title' | 'estimate'} field @returns {boolean | undefined} */
function commitField(el, field) {
  const t = task(el.dataset['id']);
  const value = nonEmpty(el.value.trim()) ?? null;
  if (!t || (field === 'title' && !hasText(value)) || value === (nonEmpty(t[field]) ?? null)) {
    return;
  }
  return updateTask(t.id, field === 'title' ? { title: value ?? t.title } : { estimate: value }, { render: false });
}
/** @param {HTMLInputElement} el */
const blurCell = el => {
  const cell = ui.editCell;
  if (!cell) {
    return;
  }
  ui.editCell = null;
  commitField(el, cell.f);
  return true;
};
/** @param {HTMLInputElement} el */
const keyCell = el => {
  if (!ui.editCell) {
    return;
  }
  const { opener } = ui.editCell;
  blurCell(el);
  render();
  if (hasText(opener)) {
    tryFocus(opener);
  }
};
/** @param {HTMLInputElement} el */
const commitDrawerTitle = el => {
  if (!(el.value.trim() !== '')) {
    el.value = el.defaultValue;
  }
  return commitField(el, 'title');
};

/* subtasks */
/** @param {ActionTarget} el */
const toggleSub = el => {
  const t = task(el.dataset['id']);
  const s = t?.subtasks.find(x => x.id === el.dataset['sid']);
  if (!t || !s) {
    return;
  }
  if (!s.done) {
    fxSet({ done: s.id });
  }
  mutate(() => {
    domainUpdateSubtask(D(), t, s.id, { done: !s.done }, { by: D().me, fmtDate });
  });
};
/** @param {ActionTarget} el */
const rmSub = el => {
  const t = task(el.dataset['id']);
  if (!t) {
    return;
  }
  const sid = el.dataset['sid'];
  if (!hasText(sid)) {
    return;
  }
  const finish = captureUndo({ tasks: row => row.id === t.id && ['subtasks'] });
  if (ui.subOpen?.sid === sid) {
    ui.subOpen = null;
  }
  if (mutate(() => domainRemoveSubtask(D(), t, sid))) {
    toast('Subtask deleted', { action: 'Undo', onAction: renderUndo(finish()) });
  }
};
/** @param {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} el */
const addSub = el => {
  const t = task(el.dataset['id']);
  const v = el.value.trim();
  if (!t || v === '') {
    return;
  }
  const nid = uid('s');
  fxSet({ added: nid });
  mutate(() => {
    domainAddSubtask(D(), t, { id: nid, title: v, done: false }, { by: D().me });
  });
  setTimeout(() => input('#d-sub')?.focus(), 0);
};
/** @param {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} el */
const addSubIssue = el => {
  const t = task(el.dataset['id']);
  const v = el.value.trim();
  if (!t || v === '') {
    return;
  }
  mutate(() => {
    createTask({
      title: v,
      project: t.project,
      parent: t.id,
      assignee: t.assignee ?? null,
      priority: t.priority,
    });
  });
  setTimeout(() => input('#d-subissue')?.focus(), 0);
};
/** @param {ActionTarget} el */
const expandRow = el => {
  const id = el.dataset['id'];
  if (!task(id) || !hasText(id)) {
    return;
  }
  ui.openTasks[id] = ui.openTasks[id] !== true;
  render();
};

/* comments */
/** @param {HTMLTextAreaElement} el */
const draft = el => {
  const tid = el.dataset['id'];
  if (!hasText(tid) || !task(tid)) {
    return;
  }
  ui.drafts[tid] = el.value;
  const end = el.selectionStart;
  const q = el.value
    .slice(0, end)
    .match(/(?:^|\s)@([A-Za-z]*)$/)
    ?.at(1);
  const prev = ui.mention;
  ui.mention = q === undefined ? null : { tid, inputId: el.id, q, end };
  if (prev || q !== undefined) {
    render();
  } else if (el.dataset['autosize'] !== undefined) {
    autosize(el);
  }
};
/** @param {HTMLTextAreaElement} editor @param {string} text @param {number} start @param {number} end */
function insertMention(editor, text, start, end) {
  editor.setRangeText(text, start, end, 'end');
  editor.focus();
  draft(editor);
}
/** @param {ActionTarget} el */
const pickMention = el => {
  if (!ui.mention) {
    return;
  }
  const { inputId, q, end } = ui.mention;
  const editor = document.getElementById(inputId);
  const name = el.dataset['name'];
  if (!(editor instanceof HTMLTextAreaElement) || !hasText(name)) {
    return;
  }
  insertMention(editor, `@${name} `, end - q.length - 1, end);
};
/** @param {HTMLElement} el */
const insertAt = el => {
  const editor = el.closest('.cbox')?.querySelector('textarea');
  if (!editor) {
    return;
  }
  const pos = editor.selectionStart;
  insertMention(editor, pos > 0 && /\S/.test(editor.value.charAt(pos - 1)) ? ' @' : '@', pos, pos);
};
/** @param {HTMLElement} el */
const postComment = el => {
  const id = el.dataset['id'];
  const t = task(id);
  if (!hasText(id) || !t) {
    return;
  }
  const txt = (nonEmpty(ui.drafts[id]) ?? '').trim();
  if (txt === '') {
    el.closest('.cbox')?.querySelector('textarea')?.focus();
    return;
  }
  if (
    mutate(() => {
      domainAddComment(D(), t, txt, { by: D().me });
      ui.drafts[id] = '';
      ui.mention = null;
      ui.drawerTab = 'comments';
    })
  ) {
    if (ui.route === 'inbox') {
      toast('Reply posted');
    }
  }
};
/** @param {ActionTarget} el */
const delComment = el => {
  const id = el.dataset['id'];
  if (!hasText(id)) {
    return;
  }
  const finish = captureUndo({ comments: isId(id) });
  mutate(() => {
    domainDeleteComment(D(), id);
  });
  toast('Comment deleted', { action: 'Undo', onAction: renderUndo(finish()) });
};
/** @param {ActionTarget} el */
const react = el => {
  const e = el.dataset['e'];
  const id = el.dataset['id'];
  if (!hasText(id) || !hasText(e)) {
    return;
  }
  ui.pop = null;
  mutate(() => {
    domainToggleReaction(D(), id, e, D().me);
  });
};

/** @param {ActionTarget} el */
const copyClaim = async el => {
  const t = task(el.dataset['id']);
  if (!t) {
    return;
  }
  await copy(`gr8r task claim ${t.key}`, 'Copied claim command. Pass --agent <name> outside Pi.');
};

export const tasksActions = {
  openTask,
  closeDrawer,
  toggleDrawerFull,
  toggleDone,
  cancelTask,
  releaseTaskClaim,
  toggleFavTask,
  dupTask,
  archiveTask,
  delTask,
  startComposer,
  cancelComposer,
  commitComposer,
  editCell,
  toggleSub,
  rmSub,
  expandRow,
  pickMention,
  insertAt,
  postComment,
  delComment,
  react,
  copyClaim,
};

export const tasksKeys = { commitComposer, commitCell: keyCell, commitTitle: keyCell, addSub, addSubIssue, postComment };

export const tasksDoubleClicks = { editCell };

export const tasksBlurs = { commitCell: blurCell, commitTitle: blurCell, commitDrawerTitle };

export const tasksInputs = { draft };
