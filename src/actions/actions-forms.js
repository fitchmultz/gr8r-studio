import { hasText, nonEmpty } from '../core/domain/base.js';
import { topModal, ui } from './actions-state.js';
import { uid } from '../core/utils.js';
import { D, canSee, mem, proj, save, task, visibleProjects } from '../core/store.js';
import { specSource } from '../components/spec-reader.js';
import { fileType, fsize } from '../ui/helpers.js';
import { mutate, toast } from '../ui/toast.js';
import { render } from '../shell/render.js';
import { openModal } from '../overlays/modals.js';
import { acceptModal, confirmDlg, curProjectId, input, isKey, projectFromKey } from './actions-utils.js';
import { createTask, applyPatch, openTask } from './actions-tasks.js';
import { newProject } from './actions-projects.js';
import { handleFiles } from './actions-spec-upload.js';
/** @import { ActionTarget } from './actions-state.js' */
/** @import { ActionModal, TaskForm } from '../../types/workspace-ui.js' */
/** @import { TaskInput, WorkspaceTask } from '../../types/fork-domain.js' */

/** @param {ActionTarget} el */
const editTask = el => {
  const t = task(el.dataset['id']);
  if (!t) {
    return;
  }
  const desc = specSource(t);
  ui.form = {
    title: t.title,
    desc,
    baseDesc: desc,
    project: t.project,
    parent: nonEmpty(t.parent) ?? null,
    status: t.status,
    assignee: nonEmpty(mem(t.assignee)?.id) ?? null,
    priority: t.priority ?? null,
    due: t.due ?? null,
    start: t.start ?? null,
    labels: [...t.labels],
    subtasks: t.subtasks.map(s => ({ ...s, assignee: nonEmpty(mem(s.assignee)?.id) ?? null })),
    subtaskDraft: '',
    files: [],
    recur: t.recur ?? null,
    more: false,
  };
  ui.errors = {};
  openModal({ type: 'task', edit: t.id });
};
/** @param {ActionTarget} [el] */
const newTask = el => {
  const d = el?.dataset || {};
  const pid = requestedProject(d.project);
  const project = hasText(pid) ? proj(pid) : visibleProjects().find(p => canSee(p) && p.status !== 'complete');
  if (!project || !canSee(project)) {
    if (hasText(pid)) {
      toast('This project is no longer available.', { kind: 'info' });
      return;
    }
    toast('Create a project before adding a task.', { kind: 'info', action: 'Create project', onAction: newProject });
    return;
  }
  ui.form = {
    title: '',
    desc: '',
    project: project.id,
    parent: nonEmpty(d.parent) ?? null,
    status: 'todo',
    assignee: nonEmpty(d.assignee) ?? D().me,
    priority: 'medium',
    due: nonEmpty(d.due) ?? null,
    start: null,
    labels: [],
    subtasks: [],
    subtaskDraft: '',
    files: [],
    recur: null,
    more: (ui.form?.more ?? false) || false,
  };
  ui.errors = {};
  openModal({ type: 'task' });
};
/** @param {string | undefined} id */
function requestedProject(id) {
  return nonEmpty(id) ?? nonEmpty(curProjectId()) ?? nonEmpty(projectFromKey(ui.composer?.ctx)) ?? task(ui.drawer)?.project;
}

/** @param {HTMLInputElement | HTMLTextAreaElement} el */
const form = el => {
  const key = el.dataset['f'];
  if (!ui.form || !isKey(['title', 'desc', 'subtaskDraft'], key)) {
    return;
  }
  ui.form[key] = el.value;
  if (key === 'title' && hasText(ui.errors.title) && el.value.trim() !== '') {
    delete ui.errors.title;
    render();
  }
};
/** @param {HTMLInputElement} el */
const formMore = el => {
  if (ui.form) {
    ui.form.more = el.checked;
  }
};
/** @param {HTMLInputElement} el */
const formFiles = el => {
  const f = ui.form;
  if (!f || !el.files) {
    return;
  }
  for (const file of el.files) {
    f.files.push({ name: file.name, size: fsize(file.size), type: fileType(file.name), raw: file });
  }
  render();
};

/** @param {TaskForm} f @param {string} title */
function appendFormSubtask(f, title) {
  f.subtasks.push({ id: uid('s'), title, done: false });
  f.subtaskDraft = '';
}

/** @param {HTMLInputElement} el */
const formAddSub = el => {
  const title = el.value.trim();
  if (!ui.form || title === '') {
    return;
  }
  appendFormSubtask(ui.form, title);
  render();
  setTimeout(() => input('#f-sub')?.focus(), 0);
};

/** @param {unknown[] | undefined} items @param {string | undefined} index */
function removeFormItem(items, index) {
  const i = Number(index);
  if (items && Number.isInteger(i) && i >= 0 && i < items.length) {
    items.splice(i, 1);
    render();
  }
}
/** @param {ActionTarget} el */
const formRmSub = el => removeFormItem(ui.form?.subtasks, el.dataset['i']);
/** @param {ActionTarget} el */
const formRmFile = el => removeFormItem(ui.form?.files, el.dataset['i']);

/** @param {TaskForm} f @returns {TaskInput} */
function taskFields(f) {
  return {
    title: f.title,
    project: f.project,
    parent: f.parent,
    status: f.status,
    assignee: f.assignee,
    priority: f.priority,
    due: f.due,
    start: hasText(f.start) && hasText(f.due) && f.start > f.due ? f.due : f.start,
    labels: f.labels,
    recur: f.recur,
    subtasks: f.subtasks,
  };
}

/** @param {TaskForm} f @param {WorkspaceTask} taskRecord */
function attachFormFiles(f, taskRecord) {
  handleFiles(
    f.files.map(file => file.raw),
    { project: taskRecord.project, task: taskRecord.id },
  );
}

/** @param {ActionModal} modal @param {TaskForm} f @param {string} id */
function submitTaskEdit(modal, f, id) {
  const original = task(id);
  if (!original) {
    acceptModal(modal);
    return;
  }
  const descEdited = f.desc !== f.baseDesc;
  const patch = { ...taskFields(f), ...(descEdited ? { descMarkdown: f.desc } : {}) };
  const commit = () => {
    if (topModal() !== modal) {
      return;
    }
    const current = task(id);
    if (!current) {
      acceptModal(modal);
      return;
    }
    if (mutate(() => applyPatch(current, patch), { render: false })) {
      acceptModal(modal);
      attachFormFiles(f, current);
      toast('Changes saved');
    }
  };
  const currentSpec = specSource(original);
  if (descEdited && f.baseDesc !== undefined && currentSpec !== f.baseDesc && currentSpec !== f.desc) {
    confirmDlg({
      title: 'Overwrite newer specification?',
      body: 'This task’s specification was updated while you were editing. Saving will replace the newer text.',
      ok: 'Overwrite',
      danger: true,
      run: commit,
    });
    return;
  }
  commit();
}

/** @param {ActionModal} modal @param {TaskForm} f */
function submitNewTask(modal, f) {
  const t = createTask({ ...taskFields(f), descMarkdown: f.desc });
  save();
  attachFormFiles(f, t);
  if (f.more) {
    Object.assign(f, { title: '', desc: '', subtasks: [], subtaskDraft: '', files: [] });
    render();
    setTimeout(() => input('#f-title')?.focus(), 0);
    toast(`Created ${t.key}`, { ms: 2000 });
    return;
  }
  acceptModal(modal);
  const project = proj(t.project);
  toast(project ? `Created ${t.key} in ${project.name}` : `Created ${t.key}`, {
    action: 'Open',
    onAction: () => openTask({ dataset: { id: t.id } }),
  });
}

const submitTask = () => {
  const modal = topModal();
  const f = ui.form;
  if (modal?.type !== 'task' || !f) {
    return;
  }
  f.title = (input('#f-title')?.value ?? f.title).trim();
  f.desc = input('#f-desc')?.value ?? f.desc;
  f.subtaskDraft = input('#f-sub')?.value ?? f.subtaskDraft;
  if (f.title === '') {
    ui.errors.title = 'Give the task a name';
    render();
    input('#f-title')?.focus();
    return;
  }
  const draft = f.subtaskDraft.trim();
  if (draft !== '') {
    appendFormSubtask(f, draft);
  }
  ui.errors = {};
  if (hasText(modal.edit)) {
    submitTaskEdit(modal, f, modal.edit);
  } else {
    submitNewTask(modal, f);
  }
};

export const formsActions = { editTask, newTask, formRmSub, formRmFile, submitTask };

export const formsInputs = { form, formMore, formFiles };

export const formsKeys = { formAddSub };
