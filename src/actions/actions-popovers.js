import { hasText, nonEmpty } from '../core/domain/base.js';
import { ui } from './actions-state.js';
import { dOff, fmtDate, iso, parse } from '../core/utils.js';
import { PSTAT } from '../core/constants.js';
import { D, mem, proj, save, task } from '../core/store.js';
import { createLabel as domainCreateLabel } from '../core/domain/lookups.js';
import { updateProject as domainUpdateProject } from '../core/domain/projects.js';
import { updateSubtask as domainUpdateSubtask } from '../core/domain/actions.js';
import { mutate, toast } from '../ui/toast.js';
import { focusKey, render } from '../shell/render.js';
import { closePop, openPop } from '../overlays/popovers.js';
import { focusPopover } from '../overlays/popover-interaction.js';
import { applyPatch, updateTask } from './actions-tasks.js';
import { errorMessage } from './actions-utils.js';
/** @import { TaskInput } from '../../types/fork-domain.js' */
/** @import { ActionTarget } from './actions-state.js' */
/** @import { ActionPopover } from '../../types/workspace-ui.js' */

/* ---------- popovers ---------- */
/** @param {HTMLElement} el @param {MouseEvent} [e] */
const pop = (el, e) => {
  const d = /** @type {ActionTarget["dataset"]} */ (el.dataset);
  const p = ui.pop;
  if (p && p.type === d.pop && p.id === d.id && p.key === d.key && p.i === (d.i === undefined ? undefined : Number(d.i)) && p.field === d.field) {
    closePop();
    return;
  }
  openPop(el, e);
};
/** @param {HTMLElement} el @param {MouseEvent} [e] */
const ctxBtn = (el, e) => {
  const r = el.getBoundingClientRect();
  const d = /** @type {ActionTarget["dataset"]} */ (el.dataset);
  const p = ui.pop;
  if (p && p.type === 'ctx' && p.id === d.id && p.ctx === d.ctx) {
    closePop();
    return;
  }
  ui.popOpener = focusKey(el);
  ui.pop = { type: 'ctx', ctx: d.ctx, id: d.id, key: d.key, vid: d.vid, x: r.left, y: r.bottom + 4, top: r.top, w: r.width };
  render();
  focusPopover(document.querySelector('.pop.floating'), e);
};
/** @param {ActionPopover} p @param {string} value */
function pickSubtaskField(p, value) {
  const t = task(p.id);
  const sb = p.i === undefined ? undefined : t?.subtasks[p.i];
  if (!t || !sb) {
    return;
  }
  const field = p.type === 'subassignee' ? 'assignee' : 'due';
  ui.pop = null;
  mutate(() => domainUpdateSubtask(D(), t, sb.id, { [field]: nonEmpty(value) ?? null }, { by: D().me, fmtDate }));
}

/** @param {ActionPopover} p @param {string} value */
function pickProjectStatus(p, value) {
  const project = proj(p.id);
  const status = Object.hasOwn(PSTAT, value) ? PSTAT[value] : undefined;
  ui.pop = null;
  if (project && status) {
    mutate(() => domainUpdateProject(D(), project, { status: value }, { by: D().me }));
    toast(`${project.name} marked ${status.name}`);
  } else {
    render();
  }
}

/** @param {ActionPopover} p @param {string} value */
function pickMemberRole(p, value) {
  const member = mem(p.id);
  ui.pop = null;
  if (member) {
    mutate(() => {
      member.role = value;
    });
    toast(`${member.name} is now ${value === 'Admin' ? 'an' : 'a'} ${value}`);
  } else {
    render();
  }
}

/** @param {ActionPopover} p @param {string} value @returns {TaskInput} */
function projectPickPatch(p, value) {
  const parent = ui.form?.parent;
  return p.id === '__form' && hasText(parent) && task(parent)?.project !== value ? { project: value, parent: null } : { project: value };
}

/** @param {ActionPopover} p @param {string} value @returns {TaskInput | undefined} */
function taskPickPatch(p, value) {
  const field = p.type === 'date' ? (p.field ?? '') : p.type;
  switch (field) {
    case 'project':
      return projectPickPatch(p, value);
    case 'due': {
      const start = task(p.id)?.start;
      return value !== '' && hasText(start) && start > value ? { due: value, start: value } : { due: nonEmpty(value) ?? null };
    }
    case 'assignee':
    case 'parent':
    case 'estimate':
    case 'start':
      return { [field]: nonEmpty(value) ?? null };
    case 'recur':
      return { recur: value === 'Does not repeat' ? null : value };
    case 'status':
    case 'priority':
      return { [field]: value };
    default:
      return;
  }
}

/** @param {ActionTarget} el */
const popPick = el => {
  const p = ui.pop;
  const value = el.dataset['v'];
  if (!hasText(p?.id) || value === undefined) {
    return;
  }
  if (p.type === 'subassignee' || (p.type === 'date' && p.field === 'subdue')) {
    pickSubtaskField(p, value);
  } else if (p.type === 'pstatus') {
    pickProjectStatus(p, value);
  } else if (p.type === 'role') {
    pickMemberRole(p, value);
  } else {
    const patch = taskPickPatch(p, value);
    if (patch) {
      ui.pop = null;
      updateTask(p.id, patch);
    }
  }
};

/** @param {ActionTarget} el */
const popToggleLabel = el => {
  const id = ui.pop?.id;
  const value = el.dataset['v'];
  if (!hasText(id) || !hasText(value)) {
    return;
  }
  const labels = (id === '__form' ? ui.form : task(id))?.labels;
  if (labels) {
    updateTask(id, { labels: labels.includes(value) ? labels.filter(x => x !== value) : [...labels, value] });
  }
};
/** @param {ActionTarget} el */
const quickCreateLabel = el => {
  const p = ui.pop;
  const name = el.dataset['name']?.trim();
  if (!hasText(p?.id) || !hasText(name)) {
    return;
  }
  try {
    const label = domainCreateLabel(D(), { name });
    const t = task(p.id);
    if (t) {
      applyPatch(t, { addLabels: [label.id] });
    } else if (p.id === '__form' && ui.form && !ui.form.labels.includes(label.id)) {
      ui.form.labels = [...ui.form.labels, label.id];
    }
    p.q = '';
    save();
    render();
    toast(`Created label “${label.name}”`);
  } catch (err) {
    toast(errorMessage(err, 'Could not create label'), { kind: 'err' });
  }
};

/** @param {ActionTarget} el */
const popToggleDep = el => {
  const t = task(ui.pop?.id);
  const value = el.dataset['v'];
  if (t && hasText(value)) {
    updateTask(t.id, t.deps.includes(value) ? { removeDeps: [value] } : { addDeps: [value] });
  }
};
/** @param {ActionTarget} el */
const popMonth = el => {
  const p = ui.pop;
  const month = parse(p?.m);
  const delta = Number(el.dataset['d']);
  if (p && month && Number.isInteger(delta)) {
    p.m = iso(new Date(month.getFullYear(), month.getMonth() + delta, 1));
    render();
  }
};
/** @param {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} el */
const popQ = el => {
  if (ui.pop) {
    ui.pop.q = el.value;
    render();
  }
};
/** @param {string} type */
export const ctxTo = type => () => {
  ui.pop = { ...ui.pop, type, q: '' };
  if (type === 'date') {
    ui.pop.m = dOff(0);
  }
  render();
  focusPopover(document.querySelector('.pop.floating'));
};
const ctxStatus = ctxTo('status');
const ctxAssign = ctxTo('assignee');
const ctxPrio = ctxTo('priority');
const ctxMove = ctxTo('project');
const ctxRole = ctxTo('role');

export const popoversActions = {
  pop,
  ctxBtn,
  popPick,
  popToggleLabel,
  quickCreateLabel,
  popToggleDep,
  popMonth,
  ctxStatus,
  ctxAssign,
  ctxPrio,
  ctxMove,
  ctxRole,
};

export const popoversInputs = { popQ };
