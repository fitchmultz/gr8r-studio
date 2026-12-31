import { hasText, nonEmpty } from '../core/domain/base.js';
import { captureLocalViewFilters, topModal, ui } from './actions-state.js';
import { dOff } from '../core/utils.js';
import { D, S, captureUndo, captureTaskRemoval, me, mem, proj, save, tasksOf } from '../core/store.js';
import { createDoc as domainCreateDoc, deleteDoc as domainDeleteDoc, updateDoc as domainUpdateDoc } from '../core/domain/files.js';
import {
  createProject as domainCreateProject,
  deleteProject as domainDeleteProject,
  duplicateProject as domainDuplicateProject,
  updateProject as domainUpdateProject,
} from '../core/domain/projects.js';
import { visibleProjectsOf } from '../core/domain/lookups.js';
import { hiddenMissionProjectIds, toggleHiddenMissionProject } from '../features/mission-control.js';
import { revokeAttachmentUrl } from '../ui/helpers.js';
import { mutate, toast } from '../ui/toast.js';
import { go, render, syncHashToState, tryFocus } from '../shell/render.js';
import { TEMPLATES, openModal } from '../overlays/modals.js';
import { acceptModal, confirmDlg, defaultProjectTab, input, isId, isKey, renderUndo } from './actions-utils.js';
import { deleteTasks } from './actions-tasks.js';
/** @import { ActionTarget } from './actions-state.js' */
/** @import { ActionModal, ProjectForm } from '../../types/workspace-ui.js' */
/** @import { ProjectInput } from '../../types/fork-domain.js' */

/** @param {string | undefined} id */
function projectTemplate(id) {
  const row = TEMPLATES.find(t => t['id'] === id);
  const icon = row?.['icon'];
  const tasks = row?.['tasks'];
  if (typeof icon === 'string' && Array.isArray(tasks)) {
    return { icon, tasks: tasks.filter(taskTitle => typeof taskTitle === 'string') };
  }
  return null;
}

/** @param {ActionTarget} el */
const toggleFavProj = el => {
  const p = proj(el.dataset['id']);
  if (!p) {
    return;
  }
  mutate(() => {
    p.fav = !(p.fav ?? false);
  });
  ui.pop = null;
  render();
  toast((p.fav ?? false) ? `Added ${p.name} to favorites` : 'Removed from favorites', { ms: 1800 });
};

/** @param {ActionTarget} el */
const toggleHideProj = el => {
  const p = proj(el.dataset['id']);
  if (!p) {
    return;
  }
  const { hidden, hidePersonal, hiddenProjects } = toggleHiddenMissionProject(visibleProjectsOf(D()), S.prefs, p.id);
  S.prefs.hidePersonal = hidePersonal;
  S.prefs.hiddenProjects = hiddenProjects;
  ui.pop = null;
  save();
  render();
  toast(hidden ? `Hidden ${p.name} on Mission Control` : `Showing ${p.name} on Mission Control`);
};
const togglePersonal = () => {
  const ids = hiddenMissionProjectIds(visibleProjectsOf(D()), S.prefs);
  if (ids.size === 0) {
    toast('Hide a project from Mission Control: open its ⋯ menu → Hide on Mission Control.', { kind: 'info', ms: 6000 });
    return;
  }
  S.prefs.hidePersonal = !(S.prefs.hidePersonal ?? false);
  save();
  render();
  if (S.prefs.hidePersonal) {
    const names = [...ids].map(id => proj(id)?.name).filter(Boolean);
    toast(names.length === 1 ? `Hidden ${names[0] ?? 'project'} on Mission Control` : `Hidden ${ids.size} projects on Mission Control`);
  } else {
    toast('Showing all projects on Mission Control');
  }
};
const clearActFilters = () => {
  ui.actFilter = 'all';
  ui.actAgent = '';
  ui.actProject = '';
  render();
  tryFocus('#main-content');
};

/* projects */
/** @param {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} el */
const projQ = el => {
  ui.projQ = el.value;
  render();
};
/** @param {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} el */
const projStatus = el => {
  ui.projStatus = el.value;
  render();
};
/** @param {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} el */
const projSort = el => {
  ui.projSort = el.value;
  render();
};
const clearProjFilters = () => {
  ui.projectWork = 'all';
  ui.projQ = '';
  ui.projStatus = 'all';
  render();
};
export const newProject = () => {
  ui.pform = { name: '', desc: '', icon: 'folder', color: 'indigo', team: me()?.team, lead: D().me, due: dOff(30), tmpl: 'blank' };
  ui.errors = {};
  openModal({ type: 'project' });
};
/** @param {ActionTarget} el */
const editProject = el => {
  const p = proj(el.dataset['id']);
  if (!p) {
    return;
  }
  ui.pform = {
    name: p.name,
    desc: p.desc ?? '',
    icon: p.icon,
    color: p.color,
    team: p.team,
    lead: nonEmpty(mem(p.lead)?.id) ?? D().me,
    due: p.due,
    tmpl: 'blank',
  };
  ui.errors = {};
  openModal({ type: 'project', edit: p.id });
};
/** @param {HTMLInputElement | HTMLTextAreaElement} el */
const pform = el => {
  const key = el.dataset['f'];
  if (!ui.pform || !isKey(['name', 'desc', 'due'], key)) {
    return;
  }
  ui.pform[key] = el.value;
  if (key === 'name' && hasText(ui.errors.pname) && el.value.trim() !== '') {
    delete ui.errors.pname;
    render();
  }
};
/** @param {ActionTarget} el */
const pformSet = el => {
  const { f, v } = el.dataset;
  if (!ui.pform || !isKey(['icon', 'color', 'tmpl'], f) || v === undefined) {
    return;
  }
  ui.pform[f] = v;
  if (f === 'tmpl') {
    const template = projectTemplate(v);
    if (template && ui.pform.icon === 'folder') {
      ui.pform.icon = template.icon === 'file' ? 'folder' : template.icon;
    }
  }
  render();
};
/** @param {ProjectInput} f @param {string} [tmplId] */
export function createProject(f, tmplId) {
  const template = projectTemplate(tmplId);
  return domainCreateProject(D(), f, { by: D().me, tz: S.prefs.tz, starterTasks: template?.tasks ?? [] });
}

/** @param {ActionModal} modal @param {string} id @param {ProjectForm} fields */
function submitProjectEdit(modal, id, fields) {
  const p = proj(id);
  if (!p) {
    acceptModal(modal);
    toast('This project is no longer available.', { kind: 'info' });
    return;
  }
  if (mutate(() => domainUpdateProject(D(), p, fields, { by: D().me }), { render: false })) {
    acceptModal(modal);
    toast('Project updated');
  }
}

const submitProject = () => {
  const modal = topModal();
  const f = ui.pform;
  if (modal?.type !== 'project' || !f) {
    return;
  }
  f.name = (input('#p-name')?.value ?? f.name).trim();
  f.desc = input('#p-desc')?.value ?? f.desc;
  if (f.name === '') {
    ui.errors.pname = 'Give the project a name';
    render();
    input('#p-name')?.focus();
    return;
  }
  if (hasText(modal.edit)) {
    submitProjectEdit(modal, modal.edit, f);
    return;
  }
  const p = createProject(f, f.tmpl);
  save();
  acceptModal(modal);
  go('project', { id: p.id, tab: f.tmpl === 'blank' ? 'overview' : defaultProjectTab() });
  const count = tasksOf(p.id).length;
  toast(`Created ${p.name}${count !== 0 ? ` with ${count} starter tasks` : ''}`);
};
/** @param {ActionTarget} el */
const dupProject = el => {
  const p = proj(el.dataset['id']);
  if (!p) {
    return;
  }
  ui.pop = null;
  const n = domainDuplicateProject(D(), p, { by: D().me });
  save();
  render();
  toast(`Duplicated ${p.name}`, { action: 'Open', onAction: () => go('project', { id: n.id }) });
};
/** @param {ActionTarget} el */
const archiveProject = el => {
  const p = proj(el.dataset['id']);
  if (!p) {
    return;
  }
  confirmDlg({
    title: `Archive ${p.name}?`,
    body: 'The project will be hidden from the sidebar and project lists. Tasks, files, and comments are kept, and you can restore it from Settings → Projects.',
    ok: 'Archive project',
    icon: 'archive',
    run: () => {
      const finish = captureUndo({
        projects: isId(p.id),
        tasks: t =>
          t.project === p.id &&
          (hasText(t.claimedBy) || (t.claimedAt ?? 0) > 0 || hasText(t.claimedSessionId) || (t.claimExpiresAt ?? 0) > 0 || hasText(t.lastAgent))
            ? ['claimedBy', 'claimedAt', 'claimedSessionId', 'claimExpiresAt', 'lastAgent']
            : false,
      });
      if (
        mutate(() => {
          domainUpdateProject(D(), p, { archived: true }, { by: D().me });
        })
      ) {
        if (ui.route === 'project' && ui.params.id === p.id) {
          go('projects');
        }
        toast(`Archived ${p.name}`, { action: 'Undo', onAction: renderUndo(finish()) });
      }
    },
  });
};
/** @param {ActionTarget} el */
const restoreProject = el => {
  const p = proj(el.dataset['id']);
  if (!p) {
    return;
  }
  mutate(() => {
    domainUpdateProject(D(), p, { archived: false }, { by: D().me });
  });
  toast(`Restored ${p.name}`);
};
/** @param {ActionTarget} el */
const delProject = el => {
  const p = proj(el.dataset['id']);
  if (!p) {
    return;
  }
  const n = tasksOf(p.id).length;
  confirmDlg({
    title: `Delete ${p.name}?`,
    body: `This permanently deletes the project and its <b>${n} task${n === 1 ? '' : 's'}</b>, files, and comments for everyone. This can't be undone.`,
    ok: 'Delete project',
    danger: true,
    typeName: p.name,
    run: () => {
      const ids = D()
        .tasks.filter(t => t.project === p.id)
        .map(t => t.id);
      const finish = captureTaskRemoval(ids, p.id);
      const finishFilters = captureLocalViewFilters('project', p.id);
      const fileIds = new Set(
        D()
          .files.filter(f => f.project === p.id)
          .map(f => f.id),
      );
      if (
        mutate(() => {
          deleteTasks(ids);
          domainDeleteProject(D(), p, { views: S.views });
        })
      ) {
        fileIds.forEach(revokeAttachmentUrl);
        if (ui.route === 'project' && ui.params.id === p.id) {
          go('projects');
        }
        const undo = renderUndo(finish());
        const undoFilters = finishFilters();
        toast(`Deleted ${p.name}`, {
          action: 'Undo',
          onAction: () => {
            undoFilters();
            undo();
          },
        });
      }
    },
  });
};
/** @param {ActionTarget} el */
const requestAccess = el => {
  const p = proj(el.dataset['id']);
  toast(`Access requested. We'll notify you when ${nonEmpty(mem(p?.lead)?.name) ?? 'the owner'} responds.`);
};

/* project docs */
/** @param {ActionTarget} el */
const selDoc = el => {
  const { project, id } = el.dataset;
  if (!hasText(project) || !hasText(id)) {
    return;
  }
  (ui.docSel ??= {})[project] = id;
  if (ui.route === 'project' && ui.params.id === project && ui.params.tab === 'docs') {
    ui.params = { ...ui.params, doc: id };
    syncHashToState(true);
  } else {
    delete ui.params.doc;
  }
  render();
};
/** @param {ActionTarget} el */
const openDocSearch = el => {
  const { project, id } = el.dataset;
  if (!hasText(project) || !hasText(id)) {
    return;
  }
  (ui.docSel ??= {})[project] = id;
  go('project', { id: project, tab: 'docs', doc: id });
};
/** @param {ActionTarget} el */
const newDoc = el => {
  const pid = el.dataset['project'];
  if (!hasText(pid)) {
    return;
  }
  openModal({
    type: 'prompt',
    title: 'New document',
    label: 'Document title',
    value: '',
    ok: 'Create doc',
    run: /** @param {string} value */ value => {
      const title = value.trim();
      if (title === '') {
        return 'Enter a document title';
      }
      const doc = domainCreateDoc(D(), { project: pid, title });
      (ui.docSel ??= {})[pid] = doc.id;
      (ui.docEdit ??= {})[doc.id] = true;
      if (ui.route === 'project' && ui.params.id === pid && ui.params.tab === 'docs') {
        ui.params = { ...ui.params, doc: doc.id };
        syncHashToState(true);
      }
      save();
      setTimeout(() => input('#doc-body')?.focus(), 0);
      return true;
    },
  });
};
/** @param {ActionTarget} el */
const toggleEditDoc = el => {
  const doc = D().docs.find(d => d.id === el.dataset['id']);
  if (!doc) {
    return;
  }
  ui.docEdit = ui.docEdit || {};
  const cur = ui.docEdit[doc.id] ?? !hasText(doc.body);
  const editing = !cur;
  ui.docEdit[doc.id] = editing;
  render();
  if (editing) {
    setTimeout(() => input('#doc-body')?.focus(), 0);
  }
};
/** @param {HTMLTextAreaElement} el */
const docBody = el => {
  const doc = D().docs.find(d => d.id === el.dataset['id']);
  if (!doc) {
    return;
  }
  doc.body = el.value;
  doc.updated = Date.now();
  doc.updatedBy = D().me;
  save();
};
/** @param {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} el */
const commitDocTitle = el => {
  const doc = D().docs.find(d => d.id === el.dataset['id']);
  if (!doc) {
    return false;
  }
  const next = el.value.trim();
  if (next === '') {
    el.value = doc.title;
    return false;
  }
  return next !== doc.title && mutate(() => domainUpdateDoc(D(), doc.id, { title: next }), { render: false });
};
/** @param {ActionTarget} el */
const togglePinDoc = el => {
  const doc = D().docs.find(d => d.id === el.dataset['id']);
  if (!doc) {
    return;
  }
  mutate(() => domainUpdateDoc(D(), doc.id, { pinned: !(doc.pinned ?? false) }));
};
/** @param {ActionTarget} el */
const deleteDoc = el => {
  const doc = D().docs.find(d => d.id === el.dataset['id']);
  if (!doc) {
    return;
  }
  confirmDlg({
    title: `Delete “${doc.title}”?`,
    body: 'This document will be removed from the project.',
    ok: 'Delete doc',
    danger: true,
    run: () => {
      const finish = captureUndo({ docs: isId(doc.id) });
      if (
        mutate(() => {
          domainDeleteDoc(D(), doc.id);
          if (hasText(doc.project) && ui.docSel?.[doc.project] === doc.id) {
            delete ui.docSel[doc.project];
          }
          if (ui.route === 'project' && ui.params.id === doc.project && ui.params.tab === 'docs') {
            delete ui.params.doc;
            syncHashToState(true);
          }
        })
      ) {
        toast(`Deleted “${doc.title}”`, { action: 'Undo', onAction: renderUndo(finish()) });
      }
    },
  });
};

export const projectsActions = {
  toggleFavProj,
  toggleHideProj,
  togglePersonal,
  clearActFilters,
  clearProjFilters,
  newProject,
  editProject,
  pformSet,
  submitProject,
  dupProject,
  archiveProject,
  restoreProject,
  delProject,
  requestAccess,
  selDoc,
  openDocSearch,
  newDoc,
  toggleEditDoc,
  togglePinDoc,
  deleteDoc,
};

export const projectsInputs = { projQ, projStatus, projSort, pform, docBody };

export const projectsBlurs = { commitDocTitle };
