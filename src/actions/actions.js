/* =====================================================================
   ACTIONS · INPUT HANDLERS · DRAG & DROP · KEYBOARD · INIT
   ===================================================================== */
import { $, $$, addD, dOff, esc, fmtDate, iso, parse, uid } from '../core/utils.js';
import { PR, PSTAT, VIEW_SORT_LABELS, isClosedStatus } from '../core/constants.js';
import { seed } from '../data/seed.js';
import {
  D,
  S,
  adjustUnreadCount,
  calendarDate,
  canSee,
  captureUndo,
  captureTaskRemoval,
  commentsOf,
  labelOf,
  logAct,
  me,
  mem,
  proj,
  save,
  saveViewState,
  task,
  tasksOf,
  unreadNotifCount,
  visibleProjects,
} from '../core/store.js';
import {
  RECUR_DAYS,
  addComment as domainAddComment,
  addSubtask as domainAddSubtask,
  applyTaskPatch,
  attachFileRecord,
  createDoc as domainCreateDoc,
  createLabel as domainCreateLabel,
  createProject as domainCreateProject,
  createTask as domainCreateTask,
  deleteComment as domainDeleteComment,
  deleteDoc as domainDeleteDoc,
  deleteLabel as domainDeleteLabel,
  deleteProject as domainDeleteProject,
  deleteTasks as domainDeleteTasks,
  deleteWorkspaceFile,
  duplicateProject as domainDuplicateProject,
  duplicateTask as domainDuplicateTask,
  releaseTask as domainReleaseTask,
  removeSubtask as domainRemoveSubtask,
  toggleReaction as domainToggleReaction,
  updateDoc as domainUpdateDoc,
  updateLabel as domainUpdateLabel,
  updateProject as domainUpdateProject,
  visibleProjectsOf,
  updateSubtask as domainUpdateSubtask,
} from '../core/domain.js';
import { isSyncEnabled, loadMoreFeed, markAllInboxReadRemote, syncNow, uploadBlobToServer } from '../core/sync.js';
import { dismissOlder } from '../features/needs-inbox.js';
import { hiddenMissionProjectIds, toggleHiddenMissionProject } from '../features/mission-control.js';
import { specSource } from '../components/spec-reader.js';
import { manualColumn } from '../views/board.js';
import { fileType, formatAgentLabel, fsize, revokeAttachmentUrl } from '../ui/helpers.js';
import { effectiveDark } from '../core/theme.js';
import { mutate, toast } from '../ui/toast.js';
import { autosize, buildRouteHash, dismissDrawerInHistory, focusKey, fxSet, go, render, syncHashToState, tryFocus } from '../shell/render.js';
import { viewOf } from '../shell/view-engine.js';
import { TEMPLATES, closeModal, openModal } from '../overlays/modals.js';
import { closePop, openPop, tgt } from '../overlays/popovers.js';
import { focusPopover } from '../overlays/popover-interaction.js';

export const A = {},
  IN = {},
  KEY = {},
  DBL = {},
  BLUR = {};

export { RECUR_DAYS };

// History navigation can clear the active editor without closing it explicitly.
const specDrafts = new Map();
function clearSpecEdit() {
  if (S.ui.specEdit) specDrafts.delete(S.ui.specEdit.id);
  S.ui.specEdit = null;
}
function discardSpec(next) {
  const draft = S.ui.specEdit;
  const run = () => {
    clearSpecEdit();
    next();
  };
  if (!draft || draft.value === draft.base) return run();
  confirmDlg({
    title: 'Discard specification changes?',
    body: 'Your unsaved changes to this specification will be lost.',
    ok: 'Discard changes',
    danger: true,
    run,
  });
}

/* ---------- task mutations ---------- */
export function createTask(f) {
  const t = domainCreateTask(D(), f, { by: D().me, allowUntitled: true });
  fxSet({ added: t.id });
  return t;
}
export function applyPatch(t, patch) {
  const res = applyTaskPatch(D(), t, patch, { by: D().me, fmtDate });
  if (res.completed) fxSet({ done: t.id });
  if (res.spawned) fxSet({ added: res.spawned.id });
  return res.messages;
}
export function updateTask(id, patch, opt = {}) {
  if (id === '__form') {
    Object.assign(S.ui.form, patch);
    render();
    return;
  }
  const t = task(id);
  if (!t) return;
  let msgs = [];
  try {
    mutate(() => {
      msgs = applyPatch(t, patch);
    }, opt);
    msgs.forEach(m => toast(m, { kind: 'info' }));
    return true;
  } catch (err) {
    toast(err?.message || 'Could not update task', { kind: 'err' });
    return false;
  }
}
export function confirmDlg(o) {
  S.ui.confirmText = '';
  openModal({ type: 'confirm', ...o });
}
const isId = id => row => row.id === id;
function renderUndo(undo) {
  return () => {
    undo();
    render();
  };
}
export async function copy(text, msg = 'Link copied') {
  try {
    await navigator.clipboard.writeText(text);
    toast(msg);
  } catch {
    toast("Copy isn't available here — " + text, { kind: 'info', ms: 6000 });
  }
}
export function loadingBtn(id, ms, fn) {
  const b = document.getElementById(id);
  if (b) {
    b.classList.add('is-loading');
    b.setAttribute('aria-busy', 'true');
  }
  setTimeout(fn, ms);
}
export function curProjectId() {
  if (S.ui.route === 'project') return S.ui.params.id;
  return null;
}
export function projectFromKey(key) {
  if (!key) return null;
  if (key.startsWith('p:')) return key.slice(2);
  if (key.startsWith('sv:')) return D().savedViews.find(v => v.id === key.slice(3))?.project;
  return null;
}

/* ---------- navigation ---------- */
A.go = el => {
  const r = el.dataset.r;
  const p = {};
  if (el.dataset.id) p.id = el.dataset.id;
  if (el.dataset.tab) p.tab = el.dataset.tab;
  else if (r === 'project') p.tab = S.prefs.defaultTab || 'board';
  if (el.dataset.sec) p.sec = el.dataset.sec;
  S.ui.palette = null;
  while (S.ui.modals.length) closeModal();
  const tabOnly = r === 'project' && S.ui.route === 'project' && S.ui.params.id === p.id;
  go(r, p, { tab: tabOnly });
};
A.back = () => {
  const h = S.ui.history.pop();
  if (h) go(h.route, h.params, { back: true });
  else go('home');
};
A.reload = () => render();
A.openProject = el => go('project', { id: el.dataset.id, tab: S.prefs.defaultTab || 'board' });
A.set = el => {
  const k = el.dataset.k;
  let v = el.dataset.v;
  if (/Tab$|Cat$|Mode$|View$/.test(k)) fxSet({ tabs: true });
  if (k === 'inboxSel' && !v) v = null;
  S.ui[k] = v;
  if (k === 'membersTab' || k === 'searchCat') S.ui.pop = null;
  render();
};
A.toggleSide = () => {
  S.ui.collapsed = !S.ui.collapsed;
  saveViewState();
  render();
};
A.openMnav = () => {
  S.ui.mnav = true;
  render();
};
A.closeMnav = () => {
  S.ui.mnav = false;
  render();
};
A.toggleExpand = el => {
  S.ui.expanded[el.dataset.id] = !S.ui.expanded[el.dataset.id];
  render();
};
A.goTasks = el => {
  const f = el.dataset.f;
  const v = viewOf('tasks');
  v.mode = 'list';
  v.filters =
    f === 'open'
      ? [{ f: 'status', op: 'not', v: ['done', 'canceled'] }]
      : f === 'done'
        ? [
            { f: 'status', op: 'is', v: ['done'] },
            { f: 'updated', op: 'is', v: ['7'] },
          ]
        : f === 'overdue'
          ? [{ f: 'due', op: 'is', v: ['overdue'] }]
          : [];
  go('tasks');
};
A.goFilteredList = el => {
  const v = viewOf('p:' + el.dataset.id);
  v.filters = [{ f: 'status', op: 'is', v: [el.dataset.st] }];
  v.group = 'status';
  go('project', { id: el.dataset.id, tab: 'list' }, { tab: true });
};

/* ---------- theme ---------- */
A.setTheme = el => {
  S.prefs.theme = el.dataset.v;
  save();
  render();
};
A.toggleDark = () => {
  S.prefs.theme = effectiveDark() ? 'light' : 'dark';
  save();
  S.ui.palette = null;
  render();
  toast(effectiveDark() ? 'Dark mode on' : 'Light mode on', { kind: 'info', ms: 1800 });
};
A.setPref = el => {
  S.prefs[el.dataset.k] = el.dataset.v;
  save();
  render();
};

/* ---------- popovers ---------- */
A.pop = (el, e) => {
  const d = el.dataset;
  const p = S.ui.pop;
  if (p && p.type === d.pop && p.id === d.id && p.key === d.key && p.i == (d.i != null ? +d.i : undefined) && p.field === d.field) {
    closePop();
    return;
  }
  openPop(el, e);
};
A.ctxBtn = (el, e) => {
  const r = el.getBoundingClientRect();
  const d = el.dataset;
  const p = S.ui.pop;
  if (p && p.type === 'ctx' && p.id === d.id && p.ctx === d.ctx) {
    closePop();
    return;
  }
  S.ui.popOpener = focusKey(el);
  S.ui.pop = { type: 'ctx', ctx: d.ctx, id: d.id, key: d.key, vid: d.vid, x: r.left, y: r.bottom + 4, top: r.top, w: r.width };
  render();
  focusPopover(document.querySelector('.pop.floating'), e);
};
A.popPick = el => {
  const p = S.ui.pop;
  if (!p) return;
  let v = el.dataset.v;
  if (p.type === 'subassignee' || (p.type === 'date' && p.field === 'subdue')) {
    const t = task(p.id);
    const sb = t?.subtasks[p.i];
    if (!sb) return;
    const k = p.type === 'subassignee' ? 'assignee' : 'due';
    v = v || null;
    S.ui.pop = null;
    mutate(() => {
      domainUpdateSubtask(D(), t, sb.id, { [k]: v }, { by: D().me, fmtDate });
    });
    return;
  }
  if (p.type === 'pstatus') {
    const pr = proj(p.id);
    if (!pr) {
      S.ui.pop = null;
      render();
      return;
    }
    mutate(() => {
      domainUpdateProject(D(), pr, { status: v }, { by: D().me });
    });
    S.ui.pop = null;
    render();
    toast(`${pr.name} marked ${PSTAT[v].name}`);
    return;
  }
  if (p.type === 'role') {
    const m = mem(p.id);
    if (!m) {
      S.ui.pop = null;
      render();
      return;
    }
    mutate(() => {
      m.role = v;
    });
    S.ui.pop = null;
    render();
    toast(`${m.name} is now ${v === 'Admin' ? 'an' : 'a'} ${v}`);
    return;
  }
  const field = {
    status: 'status',
    priority: 'priority',
    assignee: 'assignee',
    project: 'project',
    parent: 'parent',
    recur: 'recur',
    estimate: 'estimate',
    date: p.field,
  }[p.type];
  if (!field) return;
  if ((field === 'assignee' || field === 'parent') && !v) v = null;
  if (field === 'recur' && v === 'Does not repeat') v = null;
  if ((field === 'estimate' || field === 'due' || field === 'start') && !v) v = null;
  S.ui.pop = null;
  const patch = { [field]: v };
  if (field === 'project' && p.id === '__form' && S.ui.form?.parent && task(S.ui.form.parent)?.project !== v) {
    patch.parent = null;
  }
  if (field === 'due' && v && p.id !== '__form') {
    const t = task(p.id);
    if (t?.start && t.start > v) patch.start = v;
  }
  updateTask(p.id, patch);
};
A.popToggleLabel = el => {
  const p = S.ui.pop;
  if (!p) return;
  const t = tgt(p);
  if (!t?.labels) return;
  const v = el.dataset.v;
  const labels = t.labels.includes(v) ? t.labels.filter(x => x !== v) : [...t.labels, v];
  updateTask(p.id, { labels });
};
A.quickCreateLabel = el => {
  const p = S.ui.pop;
  if (!p) return;
  const name = (el.dataset.name || '').trim();
  if (!name) return;
  const t = tgt(p);
  let created = null;
  try {
    if (
      !mutate(() => {
        created = domainCreateLabel(D(), { name });
        if (p.id !== '__form' && t) {
          applyPatch(t, { addLabels: [created.id] });
        }
      })
    )
      return;
  } catch (err) {
    toast(err.message, { kind: 'err' });
    return;
  }
  if (p.id === '__form' && t && created && !t.labels.includes(created.id)) {
    t.labels = [...t.labels, created.id];
  }
  S.ui.pop.q = '';
  render();
  toast(`Created label “${created.name}”`);
};
IN.newLabelName = el => {
  S.ui.newLabelName = el.value;
};
A.setNewLabelColor = el => {
  S.ui.newLabelColor = el.dataset.v;
  render();
};
A.createLabelSetting = () => {
  const input = $('#set-lbl-name');
  const name = (input?.value ?? S.ui.newLabelName ?? '').trim();
  if (!name) return;
  let created = null;
  try {
    if (
      mutate(() => {
        const chosenColor = S.ui.newLabelColor;
        created = domainCreateLabel(D(), { name, color: chosenColor });
        S.ui.newLabelColor = null;
        S.ui.newLabelName = '';
        if (input) input.value = '';
      })
    ) {
      toast(`Created label “${created.name}”`);
    }
  } catch (err) {
    toast(err.message, { kind: 'err' });
  }
};
A.recolorLabelSetting = el => {
  const cur = labelOf(el.dataset.id);
  if (!cur) return;
  try {
    mutate(() => domainUpdateLabel(D(), cur.id, { color: el.dataset.v }));
  } catch (err) {
    toast(err.message, { kind: 'err' });
  }
};
A.renameLabelSetting = el => {
  const cur = labelOf(el.dataset.id);
  if (!cur) return;
  openModal({
    type: 'prompt',
    title: 'Rename label',
    label: 'Label name',
    value: cur.name,
    ok: 'Save',
    run: val => {
      const next = val.trim();
      if (!next) return 'Enter a label name';
      if (next === cur.name) return true;
      mutate(() => domainUpdateLabel(D(), cur.id, { name: next }));
      toast(`Renamed label to “${next}”`);
      return true;
    },
  });
};
A.deleteLabelSetting = el => {
  const cur = labelOf(el.dataset.id);
  if (!cur) return;
  const used = D().tasks.filter(t => !t.archived && (t.labels || []).includes(cur.id)).length;
  confirmDlg({
    title: `Delete label “${cur.name}”?`,
    body: used ? `This label will be removed from <b>${used} task${used === 1 ? '' : 's'}</b>.` : 'This label is not currently used on any active tasks.',
    ok: 'Delete label',
    danger: true,
    run: () => {
      const usesFilter = v => v.filters?.some(f => f.f === 'labels' && f.v?.includes(cur.id));
      const finish = captureUndo({ labels: isId(cur.id), tasks: t => t.labels?.includes(cur.id) && ['labels'], savedViews: v => usesFilter(v) && ['filters'] });
      const filters = Object.entries(S.views)
        .filter(([, v]) => usesFilter(v))
        .map(([key, v]) => [key, structuredClone(v.filters)]);
      if (mutate(() => domainDeleteLabel(D(), cur.id, { views: S.views }))) {
        const undo = renderUndo(finish());
        const changed = filters.map(([key, prior]) => [key, prior, JSON.stringify(S.views[key].filters)]);
        toast(`Deleted label “${cur.name}”`, {
          action: 'Undo',
          onAction: () => {
            for (const [key, prior, after] of changed) if (S.views[key] && JSON.stringify(S.views[key].filters) === after) S.views[key].filters = prior;
            undo();
          },
        });
      }
    },
  });
};
A.popToggleDep = el => {
  const p = S.ui.pop;
  if (!p) return;
  const t = task(p.id);
  if (!t) return;
  const v = el.dataset.v;
  updateTask(p.id, t.deps.includes(v) ? { removeDeps: [v] } : { addDeps: [v] });
};
A.popMonth = el => {
  const p = S.ui.pop;
  const m = parse(p.m);
  p.m = iso(new Date(m.getFullYear(), m.getMonth() + +el.dataset.d, 1));
  render();
};
IN.popQ = el => {
  if (S.ui.pop) {
    S.ui.pop.q = el.value;
    render();
  }
};
export const ctxTo = type => () => {
  S.ui.pop = { ...S.ui.pop, type, q: '' };
  if (type === 'date') S.ui.pop.m = dOff(0);
  render();
  focusPopover(document.querySelector('.pop.floating'));
};
A.ctxStatus = ctxTo('status');
A.ctxAssign = ctxTo('assignee');
A.ctxPrio = ctxTo('priority');
A.ctxMove = ctxTo('project');
A.ctxRole = ctxTo('role');

/* ---------- tasks ---------- */
A.openTask = el => {
  const id = el.dataset.id;
  const t = task(id);
  if (!t) return;
  if (!canSee(proj(t.project))) {
    toast("You don't have access to that task", { kind: 'err' });
    return;
  }
  while (S.ui.modals.length) closeModal();
  if (S.ui.specEdit && S.ui.specEdit.id !== id) return discardSpec(() => A.openTask(el));
  if (el.isConnected && !el.closest('.drawer')) S.ui.drawerOpener = focusKey(el);
  const prevDrawer = S.ui.drawer;
  S.ui.specEdit ??= specDrafts.get(id) ?? null;
  S.ui.drawer = id;
  S.ui.drawerFull = S.prefs.openTasks === 'full' || (S.ui.drawerFull && prevDrawer === id);
  S.ui.pop = null;
  S.ui.palette = null;
  S.ui.mention = null;
  S.ui.subOpen = null;
  S.ui.drawerTab = S.ui.drawerTab || 'comments';
  syncHashToState();
  render();
  const dr = $('.drawer');
  if (dr && !dr.contains(document.activeElement)) dr.focus({ preventScroll: true });
};
A.closeDrawer = () =>
  discardSpec(() => {
    if (!dismissDrawerInHistory()) render();
  });
A.skipToContent = () => {
  const c = $('#main-content');
  c?.focus();
};
A.projUp = el => A._projMove(el, -1);
A.projDown = el => A._projMove(el, 1);
A._projMove = (el, d) => {
  const vis = visibleProjects().map(p => p.id);
  const i = vis.indexOf(el.dataset.id);
  const j = i + d;
  if (j < 0 || j >= vis.length) return;
  const o = D().projOrder;
  const a = o.indexOf(vis[i]),
    b = o.indexOf(vis[j]);
  [o[a], o[b]] = [o[b], o[a]];
  S.ui.pop = null;
  save();
  render();
  toast(`Moved ${proj(el.dataset.id).name} ${d < 0 ? 'up' : 'down'}`, { ms: 1600 });
};
A.toggleDrawerFull = () => {
  S.ui.drawerFull = !S.ui.drawerFull;
  render();
};
A.toggleDone = el => {
  const t = task(el.dataset.id);
  if (!t) return;
  const wasClosed = isClosedStatus(t.status);
  S.ui.pop = null;
  updateTask(t.id, { status: wasClosed ? (t.prevStatus && !isClosedStatus(t.prevStatus) ? t.prevStatus : 'todo') : 'done' });
  if (!wasClosed) toast(`Completed “${t.title}”`, { action: 'Undo', onAction: () => updateTask(t.id, { status: t.prevStatus || 'todo' }) });
};
A.cancelTask = el => {
  const t = task(el.dataset.id);
  if (!t || t.status === 'canceled') return;
  const prev = t.status;
  S.ui.pop = null;
  updateTask(t.id, { status: 'canceled' });
  toast(`Canceled “${t.title}”`, { action: 'Undo', onAction: () => updateTask(t.id, { status: prev }) });
};
A.releaseTaskClaim = el => {
  const t = task(el.dataset.id);
  if (!t || !t.claimedBy) return;
  const prevAgent = t.claimedBy;
  if (mutate(() => domainReleaseTask(D(), t))) {
    toast(`Released claim from ${formatAgentLabel(prevAgent)}`);
  }
};
A.toggleFavTask = el => {
  const t = task(el.dataset.id);
  mutate(() => {
    t.fav = !t.fav;
  });
  S.ui.pop = null;
  toast(t.fav ? 'Added to favorites' : 'Removed from favorites', { ms: 1800 });
  render();
};
A.toggleFavProj = el => {
  const p = proj(el.dataset.id);
  mutate(() => {
    p.fav = !p.fav;
  });
  S.ui.pop = null;
  render();
  toast(p.fav ? `Added ${p.name} to favorites` : 'Removed from favorites', { ms: 1800 });
};
A.copyLink = el => {
  S.ui.pop = null;
  render();
  const d = el.dataset;
  const fid = d.fid || (d.id && !task(d.id) && !proj(d.id) ? d.id : null);
  const f = fid ? D().files.find(x => x.id === fid) : null;
  const hash =
    d.id && task(d.id)
      ? buildRouteHash(null, {}, task(d.id))
      : d.pid && proj(d.pid)
        ? buildRouteHash('project', { id: d.pid })
        : f && proj(f.project)
          ? buildRouteHash('project', { id: f.project, tab: 'files', file: f.id })
          : d.id && proj(d.id)
            ? buildRouteHash('project', { id: d.id })
            : buildRouteHash(S.ui.route, S.ui.params);
  copy(`${location.origin}${location.pathname}${hash}`);
};
A.copyText = el => copy(el.dataset.text, 'Copied to clipboard');
A.copyEmail = el => {
  S.ui.pop = null;
  render();
  copy(mem(el.dataset.id).email, 'Email copied');
};
A.dupTask = el => {
  const t = task(el.dataset.id);
  S.ui.pop = null;
  let n;
  mutate(() => {
    n = domainDuplicateTask(D(), t, { by: D().me });
    fxSet({ added: n.id });
  });
  toast('Task duplicated', { action: 'Open', onAction: () => A.openTask({ dataset: { id: n.id } }) });
};
A.archiveTask = el => {
  const t = task(el.dataset.id);
  const finish = captureUndo({ tasks: r => r.id === t.id || ((r.parent === t.id || r.deps?.includes(t.id)) && ['parent', 'deps']) });
  S.ui.pop = null;
  if (S.ui.drawer === t.id) dismissDrawerInHistory();
  mutate(() => {
    applyTaskPatch(D(), t, { archived: true }, { by: D().me });
  });
  toast(`Archived “${t.title}”`, { action: 'Undo', onAction: renderUndo(finish()) });
};
export function deleteTasks(ids) {
  const set = new Set(ids);
  const fileIds = (D().files || []).filter(f => f.task && set.has(f.task)).map(f => f.id);
  domainDeleteTasks(D(), ids);
  fileIds.forEach(revokeAttachmentUrl);
  if (set.has(S.ui.drawer)) dismissDrawerInHistory();
  ids.forEach(i => S.ui.sel.delete(i));
}
A.delTask = el => {
  const t = task(el.dataset.id);
  if (!t) return;
  const run = () => {
    S.ui.pop = null;
    const finish = captureTaskRemoval([t.id]);
    if (mutate(() => deleteTasks([t.id]))) toast(`Deleted “${t.title}”`, { action: 'Undo', onAction: renderUndo(finish()) });
  };
  if (S.prefs.confirmDel === false && !el.dataset.demo) return run();
  confirmDlg({
    title: 'Delete task?',
    body: `<b>${esc(t.title)}</b>${t.subtasks.length ? `, its ${t.subtasks.length} subtasks,` : ''} and ${commentsOf(t.id).length} comment${commentsOf(t.id).length === 1 ? '' : 's'} will be permanently deleted.`,
    ok: 'Delete task',
    danger: true,
    run,
  });
};
A.editTask = el => {
  const t = task(el.dataset.id);
  if (!t) return;
  const desc = specSource(t);
  S.ui.form = {
    title: t.title,
    desc,
    baseDesc: desc,
    project: t.project,
    parent: t.parent || null,
    status: t.status,
    assignee: mem(t.assignee)?.id || null,
    priority: t.priority,
    due: t.due,
    start: t.start,
    labels: [...t.labels],
    subtasks: t.subtasks.map(s => ({ ...s, assignee: mem(s.assignee)?.id || null })),
    subtaskDraft: '',
    files: [],
    recur: t.recur,
    more: false,
  };
  S.ui.errors = {};
  openModal({ type: 'task', edit: t.id });
};
A.newTask = el => {
  const d = el?.dataset || {};
  const pid = d.project || curProjectId() || projectFromKey(S.ui.composer?.ctx) || (S.ui.drawer && task(S.ui.drawer)?.project);
  const project = pid ? proj(pid) : visibleProjects().find(p => canSee(p) && p.status !== 'complete');
  if (!project || !canSee(project)) {
    if (pid) return toast('This project is no longer available.', { kind: 'info' });
    toast('Create a project before adding a task.', { kind: 'info', action: 'Create project', onAction: A.newProject });
    return;
  }
  S.ui.form = {
    title: '',
    desc: '',
    project: project.id,
    parent: d.parent || null,
    status: 'todo',
    assignee: d.assignee || D().me,
    priority: 'medium',
    due: d.due || null,
    start: null,
    labels: [],
    subtasks: [],
    subtaskDraft: '',
    files: [],
    recur: null,
    more: S.ui.form?.more || false,
  };
  S.ui.errors = {};
  openModal({ type: 'task' });
};
IN.form = el => {
  S.ui.form[el.dataset.f] = el.value;
  if (el.dataset.f === 'title' && S.ui.errors.title && el.value.trim()) {
    S.ui.errors.title = null;
    render();
  }
};
IN.formMore = el => {
  S.ui.form.more = el.checked;
};
IN.formFiles = el => {
  [...el.files].forEach(f => S.ui.form.files.push({ name: f.name, size: fsize(f.size), type: fileType(f.name), raw: f }));
  render();
};
KEY.formAddSub = el => {
  const v = el.value.trim();
  if (!v) return;
  S.ui.form.subtasks.push({ id: uid('s'), title: v, done: false });
  S.ui.form.subtaskDraft = '';
  render();
  setTimeout(() => $('#f-sub')?.focus(), 0);
};
A.formRmSub = el => {
  S.ui.form.subtasks.splice(+el.dataset.i, 1);
  render();
};
A.formRmFile = el => {
  S.ui.form.files.splice(+el.dataset.i, 1);
  render();
};
A.submitTask = () => {
  const m = S.ui.modals[S.ui.modals.length - 1];
  const f = S.ui.form;
  const title = ($('#f-title')?.value ?? f.title).trim();
  f.title = title;
  f.desc = $('#f-desc')?.value ?? f.desc;
  f.subtaskDraft = $('#f-sub')?.value ?? f.subtaskDraft;
  if (!title) {
    S.ui.errors.title = 'Give the task a name';
    render();
    $('#f-title')?.focus();
    return;
  }
  const draftSubtask = (f.subtaskDraft || '').trim();
  if (draftSubtask) {
    f.subtasks.push({ id: uid('s'), title: draftSubtask, done: false });
    f.subtaskDraft = '';
  }
  S.ui.errors = {};
  const rawFiles = f.files.map(x => x.raw).filter(Boolean);
  const base = {
    title,
    project: f.project,
    parent: f.parent || null,
    status: f.status,
    assignee: f.assignee,
    priority: f.priority,
    due: f.due,
    start: f.start && f.due && f.start > f.due ? f.due : f.start,
    labels: f.labels,
    recur: f.recur,
    subtasks: f.subtasks,
  };
  if (m.edit) {
    const t = task(m.edit);
    if (!t) {
      S.ui.modals.pop();
      render();
      return;
    }
    const descEdited = f.desc !== f.baseDesc;
    const commitEdit = () => {
      const cur = task(m.edit);
      if (!cur) return;
      if (
        !mutate(() => {
          applyPatch(cur, { ...base, ...(descEdited ? { descMarkdown: f.desc } : {}) });
        })
      )
        return;
      S.ui.modals = S.ui.modals.filter(item => item !== m);
      if (rawFiles.length) handleFiles(rawFiles, { project: cur.project, task: cur.id });
      render();
      toast('Changes saved');
    };
    if (descEdited && f.baseDesc !== undefined && specSource(t) !== f.baseDesc && specSource(t) !== f.desc) {
      confirmDlg({
        title: 'Overwrite newer specification?',
        body: 'This task’s specification was updated while you were editing. Saving will replace the newer text.',
        ok: 'Overwrite',
        danger: true,
        run: commitEdit,
      });
      return;
    }
    commitEdit();
    return;
  }
  let t;
  if (
    !mutate(() => {
      t = createTask({ ...base, descMarkdown: f.desc });
    })
  )
    return;
  if (rawFiles.length) handleFiles(rawFiles, { project: t.project, task: t.id });
  if (f.more) {
    Object.assign(f, { title: '', desc: '', subtasks: [], subtaskDraft: '', files: [] });
    render();
    setTimeout(() => $('#f-title')?.focus(), 0);
    toast(`Created ${t.key}`, { ms: 2000 });
    return;
  }
  S.ui.modals.pop();
  fxSet({ added: t.id });
  render();
  toast(`Created ${t.key} in ${proj(t.project).name}`, { action: 'Open', onAction: () => A.openTask({ dataset: { id: t.id } }) });
};

/* inline composer */
A.startComposer = el => {
  S.ui.composer = { ctx: el.dataset.ctx, group: el.dataset.group, gb: JSON.parse(el.dataset.gb || '{}') };
  S.ui.pop = null;
  render();
  setTimeout(() => $('#composer-in')?.focus(), 0);
};
A.cancelComposer = () => {
  S.ui.composer = null;
  render();
};
KEY.commitComposer = () => A.commitComposer();
A.commitComposer = () => {
  const c = S.ui.composer;
  const el = $('#composer-in');
  const v = el?.value.trim();
  if (!c) return;
  if (!v) {
    A.cancelComposer();
    return;
  }
  const f = { title: v, ...c.gb };
  f.project = f.project || projectFromKey(c.ctx) || curProjectId();
  if (c.ctx === 'mytasks') f.assignee = D().me;
  let created;
  try {
    mutate(() => {
      created = createTask(f);
    });
  } catch (err) {
    toast(err.message, { kind: 'err' });
    return;
  }
  if (created) toast(`Created ${created.key} in ${proj(created.project).name}${created.due ? `, due ${fmtDate(created.due)}` : ''}`, { ms: 2000 });
  setTimeout(() => $('#composer-in')?.focus(), 0);
};
A.editCell = DBL.editCell = el => {
  if (S.ui.drawer) dismissDrawerInHistory();
  S.ui.editCell = { id: el.dataset.id, f: el.dataset.f, opener: focusKey(el) };
  render();
  const input = $('#edit-cell');
  input?.focus();
  input?.select();
};
function commitField(el, field) {
  const t = task(el.dataset.id);
  const value = el.value.trim() || null;
  if (!t || (field === 'title' && !value) || value === (t[field] || null)) return;
  return updateTask(t.id, { [field]: value }, { render: false });
}
BLUR.commitCell = BLUR.commitTitle = el => {
  const cell = S.ui.editCell;
  if (!cell) return;
  S.ui.editCell = null;
  commitField(el, cell.f);
  return true;
};
KEY.commitCell = KEY.commitTitle = el => {
  if (!S.ui.editCell) return;
  const { opener } = S.ui.editCell;
  BLUR.commitCell(el);
  render();
  tryFocus(opener);
};
BLUR.commitDrawerTitle = el => {
  if (!el.value.trim()) el.value = el.defaultValue;
  return commitField(el, 'title');
};
KEY.blur = el => {
  el.blur();
  if (el.id === 'doc-title') tryFocus('#doc-body') || tryFocus('[data-a="toggleEditDoc"]');
  else tryFocus('.drawer-b .reader-meta button, .subview .kv button');
};

/* subtasks */
A.toggleSub = el => {
  const t = task(el.dataset.id);
  const s = t.subtasks.find(x => x.id === el.dataset.sid);
  if (!s.done) fxSet({ done: s.id });
  mutate(() => {
    domainUpdateSubtask(D(), t, s.id, { done: !s.done }, { by: D().me, fmtDate });
  });
};
A.rmSub = el => {
  const t = task(el.dataset.id);
  if (!t) return;
  const sid = el.dataset.sid;
  const finish = captureUndo({ tasks: row => row.id === t.id && ['subtasks'] });
  if (S.ui.subOpen?.sid === sid) S.ui.subOpen = null;
  if (mutate(() => domainRemoveSubtask(D(), t, sid))) toast('Subtask deleted', { action: 'Undo', onAction: renderUndo(finish()) });
};
KEY.addSub = el => {
  const t = task(el.dataset.id);
  const v = el.value.trim();
  if (!v) return;
  const nid = uid('s');
  fxSet({ added: nid });
  mutate(() => {
    domainAddSubtask(D(), t, { id: nid, title: v, done: false }, { by: D().me });
  });
  setTimeout(() => $('#d-sub')?.focus(), 0);
};
KEY.addSubIssue = el => {
  const t = task(el.dataset.id);
  const v = el.value.trim();
  if (!t || !v) return;
  mutate(() => {
    createTask({
      title: v,
      project: t.project,
      parent: t.id,
      assignee: t.assignee,
      priority: t.priority,
    });
  });
  setTimeout(() => $('#d-subissue')?.focus(), 0);
};
A.expandRow = el => {
  S.ui.openTasks[el.dataset.id] = !S.ui.openTasks[el.dataset.id];
  render();
};

/* attachments */
A.rmAttach = el => {
  const t = task(el.dataset.id);
  if (!t) return;
  const aid = el.dataset.aid;
  const f = t.attachments.find(a => a.id === aid);
  if (!f) return;
  const finish = captureUndo({ tasks: row => row.id === t.id && ['attachments'], files: row => row.id === aid });
  let revoked = false;
  if (
    mutate(() => {
      t.attachments = t.attachments.filter(a => a.id !== aid);
      const stillUsed = D().tasks.some(ot => ot.id !== t.id && (ot.attachments || []).some(a => a.id === aid));
      if (!stillUsed) {
        D().files = (D().files || []).filter(x => x.id !== aid);
        revoked = true;
      }
      logAct('removed a file from', t);
    })
  ) {
    if (revoked) revokeAttachmentUrl(aid);
    toast(`Removed ${f.name}`, { action: 'Undo', onAction: renderUndo(finish()) });
  }
};
A.filePreview = el => {
  const t = task(el.dataset.tid);
  const f = t?.attachments.find(a => a.id === el.dataset.aid);
  if (!t || !f) return;
  openModal({ type: 'filePreview', file: f, tid: t.id });
};
A.previewFile = el => {
  const f = D().files.find(x => x.id === el.dataset.id);
  if (f) openModal({ type: 'filePreview', file: f, tid: f.task });
};
export function handleFiles(files, ctx = {}) {
  if (!files || !files.length) return;
  const list = [...files];
  if (!isSyncEnabled()) {
    for (const file of list) {
      try {
        mutate(() => {
          const rec = attachFileRecord(D(), {
            name: file.name,
            type: fileType(file.name),
            size: fsize(file.size),
            sizeBytes: file.size,
            mime: file.type || undefined,
            project: ctx.project,
            task: ctx.task || null,
          });
          rec.file = file;
        });
        toast(`Uploaded ${file.name}`);
      } catch (err) {
        toast(err?.message || `Upload failed for ${file.name}`, { kind: 'err' });
      }
    }
    return;
  }
  S.ui.uploads = S.ui.uploads || [];
  for (const file of list) {
    const up = { id: uid('u'), name: file.name, size: fsize(file.size), project: ctx.project, task: ctx.task };
    S.ui.uploads.push(up);
    uploadBlobToServer(file)
      .then(blob => {
        S.ui.uploads = S.ui.uploads.filter(x => x !== up);
        mutate(() => {
          attachFileRecord(D(), {
            name: up.name,
            type: fileType(up.name),
            size: up.size,
            sizeBytes: blob.sizeBytes,
            mime: blob.mime,
            blobId: blob.blobId,
            url: blob.url,
            project: up.project,
            task: up.task || null,
          });
        });
        toast(`Uploaded ${up.name}`);
      })
      .catch(err => {
        S.ui.uploads = S.ui.uploads.filter(x => x !== up);
        render();
        toast(err.message || `Upload failed for ${up.name}`, { kind: 'err' });
      });
  }
  render();
}
IN.uploadFiles = el => {
  handleFiles(el.files, { project: el.dataset.project, task: el.dataset.task });
  el.value = '';
};

/* comments */
IN.draft = el => {
  const tid = el.dataset.id;
  S.ui.drafts[tid] = el.value;
  const end = el.selectionStart;
  const match = el.value.slice(0, end).match(/(?:^|\s)@([A-Za-z]*)$/);
  const prev = S.ui.mention;
  S.ui.mention = match ? { tid, inputId: el.id, q: match[1], end } : null;
  if (prev || match) render();
  else if (el.dataset.autosize != null) autosize(el);
};
function insertMention(input, text, start, end) {
  input.setRangeText(text, start, end, 'end');
  input.focus();
  IN.draft(input);
}
A.pickMention = el => {
  if (!S.ui.mention) return;
  const { inputId, q, end } = S.ui.mention;
  const input = document.getElementById(inputId);
  if (!input) return;
  insertMention(input, `@${el.dataset.name} `, end - q.length - 1, end);
};
A.insertAt = el => {
  const input = el.closest('.cbox').querySelector('textarea');
  const pos = input.selectionStart;
  insertMention(input, pos && /\S/.test(input.value[pos - 1]) ? ' @' : '@', pos, pos);
};
KEY.postComment = el => A.postComment(el);
A.postComment = el => {
  const id = el.dataset.id;
  const txt = (S.ui.drafts[id] || '').trim();
  if (!txt) {
    el.closest('.cbox').querySelector('textarea').focus();
    return;
  }
  const t = task(id);
  if (
    mutate(() => {
      domainAddComment(D(), t, txt, { by: D().me });
      S.ui.drafts[id] = '';
      S.ui.mention = null;
      S.ui.drawerTab = 'comments';
    })
  ) {
    if (S.ui.route === 'inbox') toast('Reply posted');
  }
};
A.delComment = el => {
  const finish = captureUndo({ comments: isId(el.dataset.id) });
  mutate(() => {
    domainDeleteComment(D(), el.dataset.id);
  });
  toast('Comment deleted', { action: 'Undo', onAction: renderUndo(finish()) });
};
A.react = el => {
  const e = el.dataset.e;
  S.ui.pop = null;
  mutate(() => {
    domainToggleReaction(D(), el.dataset.id, e, D().me);
  });
};

A.editSpec = el => {
  const t = task(el.dataset.id);
  if (!t) return;
  const value = specSource(t);
  S.ui.specEdit = specDrafts.get(t.id) ?? { id: t.id, value, base: value };
  render();
  $('#spec-editor')?.focus();
};
IN.specDraft = el => {
  const draft = S.ui.specEdit;
  draft.value = el.value;
  if (draft.value === draft.base) specDrafts.delete(draft.id);
  else specDrafts.set(draft.id, draft);
  autosize(el);
};
A.cancelSpec = () => discardSpec(render);
A.saveSpec = KEY.saveSpec = () => {
  const draft = S.ui.specEdit;
  if (!draft) return;
  const t = task(draft.id);
  if (!t) {
    clearSpecEdit();
    render();
    return;
  }
  const commitSpec = () => {
    const cur = task(draft.id);
    if (!cur) return;
    mutate(() => applyTaskPatch(D(), cur, { descMarkdown: draft.value }, { by: D().me }), { render: false });
    clearSpecEdit();
    render();
    toast('Specification saved');
  };
  const current = specSource(t);
  if (current !== draft.base && current !== draft.value) {
    confirmDlg({
      title: 'Overwrite newer specification?',
      body: 'This task’s specification was updated while you were editing. Saving will replace the newer text.',
      ok: 'Overwrite',
      danger: true,
      run: commitSpec,
    });
    return;
  }
  commitSpec();
};
A.dismissNeeds = async el => {
  const id = el.dataset.id;
  const n = D().notifs.find(x => x.id === id);
  if (n) {
    if (n.read) return;
    A.toggleRead(el);
    toast('Notification dismissed', {
      action: 'Undo',
      onAction: () => {
        const cur = D().notifs.find(x => x.id === id);
        if (cur && cur.read) A.toggleRead({ dataset: { id } });
      },
    });
    return;
  }
  try {
    await dismissOlder(id);
    toast('Notification dismissed');
  } catch (e) {
    toast(e.message, { kind: 'err' });
  }
};
A.copyClaim = el => {
  const t = task(el.dataset.id);
  if (!t) return;
  copy(`gr8r task claim ${t.key}`, 'Copied claim command. Pass --agent <name> outside Pi.');
};
A.toggleHideProj = el => {
  const p = proj(el.dataset.id);
  if (!p) return;
  const { hidden, hidePersonal, hiddenProjects } = toggleHiddenMissionProject(visibleProjectsOf(D()), S.prefs, p.id);
  S.prefs.hidePersonal = hidePersonal;
  S.prefs.hiddenProjects = hiddenProjects;
  S.ui.pop = null;
  save();
  render();
  toast(hidden ? `Hidden ${p.name} on Mission Control` : `Showing ${p.name} on Mission Control`);
};
A.togglePersonal = () => {
  const ids = hiddenMissionProjectIds(visibleProjectsOf(D()), S.prefs);
  if (!ids.size) {
    toast('Hide a project from Mission Control: open its ⋯ menu → Hide on Mission Control.', { kind: 'info', ms: 6000 });
    return;
  }
  S.prefs.hidePersonal = !S.prefs.hidePersonal;
  save();
  render();
  if (S.prefs.hidePersonal) {
    const names = [...ids].map(id => proj(id)?.name).filter(Boolean);
    toast(names.length === 1 ? `Hidden ${names[0]} on Mission Control` : `Hidden ${ids.size} projects on Mission Control`);
  } else {
    toast('Showing all projects on Mission Control');
  }
};
A.clearActFilters = () => {
  S.ui.actFilter = 'all';
  S.ui.actAgent = '';
  S.ui.actProject = '';
  render();
  tryFocus('#main-content');
};
A.toggleIdle = () => {
  (S.views.sidebar ??= {}).idleOpen = !S.views.sidebar?.idleOpen;
  saveViewState();
  render();
};
IN.missionFilter = el => {
  S.ui[el.dataset.k] = el.value;
  render();
};

/* selection & bulk */
function visibleListIds(key) {
  return $$(`[data-task-row][data-lkey="${CSS.escape(key)}"]`).map(row => row.dataset.taskRow);
}
function selectedListIds(key) {
  return visibleListIds(key).filter(id => S.ui.sel.has(id));
}
A.selRow = el => {
  const id = el.dataset.id;
  S.ui.sel.has(id) ? S.ui.sel.delete(id) : S.ui.sel.add(id);
  render();
};
A.selAll = el => {
  const ids = visibleListIds(el.dataset.key);
  const all = ids.every(i => S.ui.sel.has(i));
  ids.forEach(i => (all ? S.ui.sel.delete(i) : S.ui.sel.add(i)));
  render();
};
A.clearSel = () => {
  S.ui.sel.clear();
  render();
};
A.bulkSet = el => {
  const f = el.dataset.f;
  const v = el.dataset.v || null;
  const ids = selectedListIds(S.ui.pop.key);
  S.ui.pop = null;
  if (!ids.length) {
    render();
    return;
  }
  if (mutate(() => ids.forEach(id => applyPatch(task(id), { [f]: v })))) toast(`Updated ${ids.length} task${ids.length > 1 ? 's' : ''}`);
};
A.bulkDelete = el => {
  const ids = selectedListIds(el.dataset.key);
  if (!ids.length) {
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
      if (mutate(() => deleteTasks(ids))) toast(`Deleted ${ids.length} tasks`, { action: 'Undo', onAction: renderUndo(finish()) });
    },
  });
};

/* views: sort, group, filters, columns */
A.sortBy = el => {
  const v = viewOf(el.dataset.key);
  const f = el.dataset.f;
  if (S.ui.justResized || !Object.hasOwn(VIEW_SORT_LABELS, f)) return;
  v.sort = v.sort.f === f ? { f, dir: -v.sort.dir } : { f, dir: 1 };
  saveViewState();
  render();
};
A.setSort = el => {
  const v = viewOf(el.dataset.key);
  v.sort = { f: el.dataset.v, dir: v.sort.dir || 1 };
  S.ui.pop = null;
  saveViewState();
  render();
};
A.setSortDir = el => {
  viewOf(el.dataset.key).sort.dir = +el.dataset.v;
  saveViewState();
  render();
};
A.setGroup = el => {
  viewOf(el.dataset.key).group = el.dataset.v;
  S.ui.pop = null;
  saveViewState();
  render();
};
A.toggleGroup = el => {
  const gk = el.dataset.gk;
  S.ui.collapsedGroups[gk] = el.getAttribute('aria-expanded') === 'true';
  render();
};
A.setViewMode = el => {
  viewOf(el.dataset.key).mode = el.dataset.v;
  saveViewState();
  render();
};
A.toggleCol2 = el => {
  const v = viewOf(el.dataset.key);
  const c = el.dataset.v;
  v.hidden = v.hidden.includes(c) ? v.hidden.filter(x => x !== c) : [...v.hidden, c];
  saveViewState();
  render();
};
A.resetCols = el => {
  viewOf(el.dataset.key).colW = {};
  S.ui.pop = null;
  saveViewState();
  render();
};
IN.viewQ = el => {
  viewOf(el.dataset.key).q = el.value;
  render();
};
A.addFilter = el => {
  const v = viewOf(el.dataset.key);
  v.filters.push({ f: el.dataset.f, op: 'is', v: [] });
  if (S.ui.pop?.type === 'filter') S.ui.pop.edit = v.filters.length - 1;
  else {
    const r = el.getBoundingClientRect();
    S.ui.pop = { type: 'filter', key: el.dataset.key, x: r.left, y: r.bottom + 4, edit: v.filters.length - 1 };
  }
  saveViewState();
  render();
};
A.fEdit = el => {
  const p = S.ui.pop;
  p.edit = p.edit === +el.dataset.i ? null : +el.dataset.i;
  render();
};
A.fToggleVal = el => {
  const f = viewOf(el.dataset.key).filters[+el.dataset.i];
  const x = el.dataset.v;
  f.v = f.v.includes(x) ? f.v.filter(y => y !== x) : [...f.v, x];
  saveViewState();
  render();
};
A.rmFilter = el => {
  const v = viewOf(el.dataset.key);
  v.filters.splice(+el.dataset.i, 1);
  if (S.ui.pop && S.ui.pop.type === 'fvals') S.ui.pop = null;
  if (S.ui.pop?.type === 'filter') S.ui.pop.edit = null;
  saveViewState();
  render();
};
A.clearFilters = el => {
  const v = viewOf(el.dataset.key);
  v.filters = [];
  v.q = '';
  S.ui.pop = null;
  saveViewState();
  render();
};
IN.fField = el => {
  const f = viewOf(el.dataset.key).filters[+el.dataset.i];
  f.f = el.value;
  f.v = [];
  S.ui.pop.edit = +el.dataset.i;
  saveViewState();
  render();
};
IN.fOp = el => {
  viewOf(el.dataset.key).filters[+el.dataset.i].op = el.value;
  saveViewState();
  render();
};
A.saveView = el => {
  const key = el.dataset.key || 'p:' + el.dataset.id;
  openModal({ type: 'saveView', pid: el.dataset.id, key, layout: el.dataset.layout || 'list', nf: viewOf(key).filters.length });
};
A.saveViewSubmit = () => {
  const m = S.ui.modals[S.ui.modals.length - 1];
  const name = $('#sv-name').value.trim() || 'Untitled view';
  const type = $('#sv-type').value;
  const sourceKey = m.key || 'p:' + m.pid;
  const sv = { id: uid('v'), project: m.pid, name, type, filters: JSON.parse(JSON.stringify(viewOf(sourceKey).filters)) };
  D().savedViews.push(sv);
  save();
  S.ui.modals.pop();
  go('project', { id: m.pid, tab: 'v:' + sv.id }, { tab: true });
  toast(`Saved view “${name}”`);
};
IN.saveViewLayout = el => {
  const m = S.ui.modals[S.ui.modals.length - 1];
  if (m?.type === 'saveView') m.layout = el.value;
};
A.renameView = el => {
  const vid = el.dataset.id;
  const v = D().savedViews.find(x => x.id === vid);
  if (!v) return;
  openModal({
    type: 'prompt',
    title: 'Rename view',
    label: 'View name',
    value: v.name,
    run: val => {
      const name = val.trim();
      if (!name) return 'Enter a view name';
      const cur = D().savedViews.find(x => x.id === vid);
      if (!cur) return 'This view no longer exists.';
      if (name !== cur.name) {
        cur.name = name;
        save();
      }
      return true;
    },
  });
};
A.delView = el => {
  const v = D().savedViews.find(x => x.id === el.dataset.id);
  if (!v) return;
  S.ui.pop = null;
  const finish = captureUndo({ savedViews: isId(v.id) });
  D().savedViews = D().savedViews.filter(x => x !== v);
  save();
  if (S.ui.route === 'project' && S.ui.params.id === v.project && S.ui.params.tab === 'v:' + v.id) go('project', { id: v.project, tab: 'list' }, { tab: true });
  else render();
  toast(`Deleted view “${v.name}”`, { action: 'Undo', onAction: renderUndo(finish()) });
};

/* board column menu */
A.toggleCol = el => {
  const ck = el.dataset.ck;
  const cur = S.ui.collapsedCols[ck] ?? el.classList?.contains('collapsed') ?? false;
  S.ui.collapsedCols[ck] = !cur;
  render();
};
A.colCollapse = el => {
  S.ui.collapsedCols[S.ui.pop.key + ':' + el.dataset.id] = true;
  S.ui.pop = null;
  render();
};
A.colAdd = el => {
  const key = S.ui.pop.key;
  const pid = projectFromKey(key);
  S.ui.pop = null;
  A.startComposer({ dataset: { ctx: key, group: el.dataset.id, gb: JSON.stringify({ status: el.dataset.id, ...(pid ? { project: pid } : {}) }) } });
};
export function colTasks(key, st) {
  return $$(`[data-key="${CSS.escape(key)}"][data-drop-col="${st}"] [data-drag-card]`)
    .map(card => task(card.dataset.dragCard))
    .filter(Boolean);
}
A.colDoneAll = el => {
  const ts = colTasks(S.ui.pop.key, el.dataset.id);
  S.ui.pop = null;
  if (!ts.length) {
    render();
    return;
  }
  const finish = captureUndo({ tasks: t => ts.includes(t) }, ['tasks']);
  if (mutate(() => ts.forEach(t => applyPatch(t, { status: 'done' }))))
    toast(`Marked ${ts.length} tasks as done`, { action: 'Undo', onAction: renderUndo(finish()) });
};
A.colArchive = el => {
  const colId = el?.dataset?.id || 'done';
  const ts = colTasks(S.ui.pop.key, colId);
  S.ui.pop = null;
  if (!ts.length) {
    render();
    return;
  }
  const ids = new Set(ts.map(t => t.id));
  const finish = captureUndo({
    tasks: t => (ids.has(t.id) ? true : (ids.has(t.parent) || t.deps?.some(d => ids.has(d))) && ['parent', 'deps']),
  });
  if (mutate(() => ts.forEach(t => applyTaskPatch(D(), t, { archived: true }, { by: D().me }))))
    toast(`Archived ${ts.length} ${colId === 'canceled' ? 'canceled' : 'completed'} tasks`, { action: 'Undo', onAction: renderUndo(finish()) });
};
A.colSortPrio = el => {
  const key = S.ui.pop.key;
  const ts = manualColumn(key, el.dataset.id) ? colTasks(key, el.dataset.id) : [];
  S.ui.pop = null;
  if (!ts.length) {
    render();
    return;
  }
  const orders = ts.map(t => t.order);
  ts.sort((a, b) => PR[b.priority].w - PR[a.priority].w);
  mutate(() => ts.forEach((t, i) => (t.order = orders[i])));
};

/* calendar & timeline */
A.calNav = el => {
  const d = +el.dataset.d;
  const cur = calendarDate();
  S.ui.calDate = d === 0 ? null : S.ui.calMode === 'month' ? iso(new Date(cur.getFullYear(), cur.getMonth() + d, 1)) : iso(addD(cur, d * 7));
  render();
};
A.tlToday = () => {
  const r = $('#tl-right');
  if (r) r.scrollTo({ left: Math.max(0, +$('.tl').dataset.tlToday - 160), behavior: 'smooth' });
};
IN.tlGroup = el => {
  S.ui.tlGroup = el.value;
  render();
};

/* projects */
IN.projQ = el => {
  S.ui.projQ = el.value;
  render();
};
IN.projStatus = el => {
  S.ui.projStatus = el.value;
  render();
};
IN.projSort = el => {
  S.ui.projSort = el.value;
  render();
};
A.clearProjFilters = () => {
  S.ui.projectWork = 'all';
  S.ui.projQ = '';
  S.ui.projStatus = 'all';
  render();
};
A.newProject = () => {
  S.ui.pform = { name: '', desc: '', icon: 'folder', color: 'indigo', team: me().team, lead: D().me, due: dOff(30), tmpl: 'blank' };
  S.ui.errors = {};
  openModal({ type: 'project' });
};
A.editProject = el => {
  const p = proj(el.dataset.id);
  if (!p) return;
  S.ui.pform = {
    name: p.name,
    desc: p.desc,
    icon: p.icon,
    color: p.color,
    team: p.team,
    lead: mem(p.lead)?.id || D().me,
    due: p.due,
    tmpl: 'blank',
  };
  S.ui.errors = {};
  openModal({ type: 'project', edit: p.id });
};
IN.pform = el => {
  S.ui.pform[el.dataset.f] = el.value;
  if (el.dataset.f === 'name' && S.ui.errors.pname && el.value.trim()) {
    S.ui.errors.pname = null;
    render();
  }
};
A.pformSet = el => {
  S.ui.pform[el.dataset.f] = el.dataset.v;
  if (el.dataset.f === 'tmpl') {
    const t = TEMPLATES.find(x => x.id === el.dataset.v);
    if (t && S.ui.pform.icon === 'folder') S.ui.pform.icon = t.icon === 'file' ? 'folder' : t.icon;
  }
  render();
};
export function createProject(f, tmplId) {
  const tm = TEMPLATES.find(t => t.id === tmplId);
  return domainCreateProject(D(), f, { by: D().me, tz: S.prefs.tz, starterTasks: tm?.tasks || [] });
}
A.submitProject = () => {
  const m = S.ui.modals[S.ui.modals.length - 1];
  if (!m || m.type !== 'project') return;
  const f = S.ui.pform;
  f.name = ($('#p-name')?.value || '').trim();
  f.desc = $('#p-desc')?.value || '';
  if (!f.name) {
    S.ui.errors.pname = 'Give the project a name';
    render();
    $('#p-name')?.focus();
    return;
  }
  if (m.edit) {
    const p = proj(m.edit);
    if (!p) {
      S.ui.modals.pop();
      render();
      toast('This project is no longer available.', { kind: 'info' });
      return;
    }
    if (
      mutate(() =>
        domainUpdateProject(
          D(),
          p,
          {
            name: f.name,
            desc: f.desc,
            icon: f.icon,
            color: f.color,
            team: f.team,
            lead: f.lead,
            due: f.due,
          },
          { by: D().me },
        ),
      )
    ) {
      S.ui.modals.pop();
      render();
      toast('Project updated');
    }
    return;
  }
  let p;
  if (
    !mutate(() => {
      p = createProject(f, f.tmpl);
    })
  )
    return;
  S.ui.modals.pop();
  go('project', { id: p.id, tab: f.tmpl === 'blank' ? 'overview' : S.prefs.defaultTab || 'board' });
  toast(`Created ${p.name}${tasksOf(p.id).length ? ` with ${tasksOf(p.id).length} starter tasks` : ''}`);
};
A.dupProject = el => {
  const p = proj(el.dataset.id);
  if (!p) return;
  S.ui.pop = null;
  let n;
  mutate(() => {
    n = domainDuplicateProject(D(), p, { by: D().me });
  });
  toast(`Duplicated ${p.name}`, { action: 'Open', onAction: () => go('project', { id: n.id }) });
};
A.archiveProject = el => {
  const p = proj(el.dataset.id);
  if (!p) return;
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
          (t.claimedBy || t.claimedAt || t.claimedSessionId || t.claimExpiresAt || t.lastAgent) && [
            'claimedBy',
            'claimedAt',
            'claimedSessionId',
            'claimExpiresAt',
            'lastAgent',
          ],
      });
      if (
        mutate(() => {
          domainUpdateProject(D(), p, { archived: true }, { by: D().me });
        })
      ) {
        if (S.ui.route === 'project' && S.ui.params.id === p.id) go('projects');
        toast(`Archived ${p.name}`, { action: 'Undo', onAction: renderUndo(finish()) });
      }
    },
  });
};
A.restoreProject = el => {
  const p = proj(el.dataset.id);
  if (!p) return;
  mutate(() => {
    domainUpdateProject(D(), p, { archived: false }, { by: D().me });
  });
  toast(`Restored ${p.name}`);
};
A.delProject = el => {
  const p = proj(el.dataset.id);
  if (!p) return;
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
      const usesProject = v => v.filters?.some(f => f.f === 'project' && f.v?.includes(p.id));
      const finish = captureTaskRemoval(ids, p.id);
      const filters = Object.entries(S.views)
        .filter(([, v]) => usesProject(v))
        .map(([key, v]) => [key, structuredClone(v.filters)]);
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
        if (S.ui.route === 'project' && S.ui.params.id === p.id) go('projects');
        const undo = renderUndo(finish());
        const changed = filters.map(([key, prior]) => [key, prior, JSON.stringify(S.views[key]?.filters)]);
        toast(`Deleted ${p.name}`, {
          action: 'Undo',
          onAction: () => {
            for (const [key, prior, after] of changed) if (S.views[key] && JSON.stringify(S.views[key].filters) === after) S.views[key].filters = prior;
            undo();
          },
        });
      }
    },
  });
};
A.requestAccess = el => {
  const p = proj(el.dataset.id);
  toast(`Access requested. We'll notify you when ${mem(p?.lead)?.name || 'the owner'} responds.`);
};
IN.memQ = el => {
  S.ui.memQ = el.value;
  render();
};
IN.actWho = el => {
  S.ui.actWho = el.value;
  render();
};

/* files */
IN.fileQ = el => {
  S.ui.fileQ = el.value;
  render();
};
IN.fileType = el => {
  S.ui.fileType = el.value;
  render();
};
IN.fileSort = el => {
  S.ui.fileSort = el.value;
  render();
};
A.renameFile = el => {
  const fid = el.dataset.id;
  const f = D().files.find(x => x.id === fid);
  if (!f) return;
  openModal({
    type: 'prompt',
    title: 'Rename file',
    label: 'File name',
    value: f.name,
    run: v => {
      const name = v.trim();
      if (!name) return 'Enter a file name';
      const cur = D().files.find(x => x.id === fid);
      if (!cur) return 'This file no longer exists.';
      mutate(() => {
        const nextType = fileType(name);
        cur.name = name;
        cur.type = nextType;
        for (const t of D().tasks) {
          for (const a of t.attachments || []) {
            if (a.id === fid) {
              a.name = name;
              a.type = nextType;
            }
          }
        }
      });
      return true;
    },
  });
};
A.dupFile = el => {
  const f = D().files.find(x => x.id === el.dataset.id);
  S.ui.pop = null;
  mutate(() => {
    const i = D().files.indexOf(f);
    D().files.splice(i + 1, 0, { ...f, id: uid('f'), name: f.name.replace(/(\.[^.]+)$/, ' copy$1'), at: Date.now(), by: D().me });
  });
  toast('File duplicated');
};
A.delFile = el => {
  const fid = el.dataset.id;
  const f = D().files.find(x => x.id === fid);
  if (!f) return;
  confirmDlg({
    title: 'Delete file?',
    body: `<b>${esc(f.name)}</b> will be removed from the project${f.task ? ' and its task' : ''}.`,
    ok: 'Delete file',
    danger: true,
    run: () => {
      const cur = D().files.find(x => x.id === fid);
      if (!cur) return;
      const finish = captureUndo({ files: isId(fid), tasks: t => t.id === cur.task && ['attachments'] });
      if (
        mutate(() => {
          deleteWorkspaceFile(D(), fid, { by: D().me });
        })
      ) {
        revokeAttachmentUrl(fid);
        toast(`Deleted ${cur.name}`, { action: 'Undo', onAction: renderUndo(finish()) });
      }
    },
  });
};

/* project docs */
A.selDoc = el => {
  S.ui.docSel = S.ui.docSel || {};
  S.ui.docSel[el.dataset.project] = el.dataset.id;
  if (S.ui.route === 'project' && S.ui.params.id === el.dataset.project && S.ui.params.tab === 'docs') {
    S.ui.params = { ...S.ui.params, doc: el.dataset.id };
    syncHashToState(true);
  } else if (S.ui.params) {
    delete S.ui.params.doc;
  }
  render();
};
A.openDocSearch = el => {
  S.ui.docSel = S.ui.docSel || {};
  S.ui.docSel[el.dataset.project] = el.dataset.id;
  go('project', { id: el.dataset.project, tab: 'docs', doc: el.dataset.id });
};
A.newDoc = el => {
  const pid = el.dataset.project;
  openModal({
    type: 'prompt',
    title: 'New document',
    label: 'Document title',
    value: '',
    ok: 'Create doc',
    run: val => {
      const title = val.trim();
      if (!title) return 'Enter a document title';
      let created = null;
      if (mutate(() => (created = domainCreateDoc(D(), { project: pid, title })))) {
        S.ui.docSel = S.ui.docSel || {};
        S.ui.docSel[pid] = created.id;
        S.ui.docEdit = S.ui.docEdit || {};
        S.ui.docEdit[created.id] = true;
        if (S.ui.route === 'project' && S.ui.params.id === pid && S.ui.params.tab === 'docs') {
          S.ui.params = { ...S.ui.params, doc: created.id };
          syncHashToState(true);
        }
        setTimeout(() => $('#doc-body')?.focus(), 0);
        return true;
      }
      return false;
    },
  });
};
A.toggleEditDoc = el => {
  const doc = (D().docs || []).find(d => d.id === el.dataset.id);
  if (!doc) return;
  S.ui.docEdit = S.ui.docEdit || {};
  const cur = S.ui.docEdit[doc.id] ?? !doc.body;
  S.ui.docEdit[doc.id] = !cur;
  render();
  if (S.ui.docEdit[doc.id]) setTimeout(() => $('#doc-body')?.focus(), 0);
};
IN.docBody = el => {
  const doc = (D().docs || []).find(d => d.id === el.dataset.id);
  if (!doc) return;
  doc.body = el.value;
  doc.updated = Date.now();
  doc.updatedBy = D().me;
  save();
};
BLUR.commitDocTitle = el => {
  const doc = (D().docs || []).find(d => d.id === el.dataset.id);
  if (!doc) return;
  const next = el.value.trim();
  if (!next) {
    el.value = doc.title;
    return;
  }
  if (next !== doc.title) return mutate(() => domainUpdateDoc(D(), doc.id, { title: next }), { render: false });
};
A.togglePinDoc = el => {
  const doc = (D().docs || []).find(d => d.id === el.dataset.id);
  if (!doc) return;
  mutate(() => domainUpdateDoc(D(), doc.id, { pinned: !doc.pinned }));
};
A.deleteDoc = el => {
  const doc = (D().docs || []).find(d => d.id === el.dataset.id);
  if (!doc) return;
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
          if (S.ui.docSel?.[doc.project] === doc.id) delete S.ui.docSel[doc.project];
          if (S.ui.route === 'project' && S.ui.params.id === doc.project && S.ui.params.tab === 'docs') {
            delete S.ui.params.doc;
            syncHashToState(true);
          }
        })
      ) {
        toast(`Deleted “${doc.title}”`, { action: 'Undo', onAction: renderUndo(finish()) });
      }
    },
  });
};

/* inbox & notifications */
A.selNotif = el => {
  const n = D().notifs.find(x => x.id === el.dataset.id);
  if (!n) return;
  if (!n.read) adjustUnreadCount(-1);
  n.read = true;
  S.ui.inboxSel = n.id;
  save();
  render();
};
A.toggleRead = el => {
  const n = D().notifs.find(x => x.id === el.dataset.id);
  if (!n) return;
  adjustUnreadCount(n.read ? 1 : -1);
  n.read = !n.read;
  save();
  render();
};
A.markAllRead = async () => {
  if (!unreadNotifCount()) return;
  if (isSyncEnabled()) {
    if (!(await markAllInboxReadRemote())) {
      toast('Could not mark all notifications as read. Try again.', { kind: 'err' });
      return;
    }
  } else {
    D().notifs.forEach(x => (x.read = true));
    if ('unreadInboxCount' in D()) D().unreadInboxCount = 0;
    save();
    render();
  }
  toast('Marked all notifications as read.');
};
A.loadMoreNotifs = () => {
  loadMoreFeed('notifs');
};
A.loadMoreActivity = () => {
  loadMoreFeed('activity');
};
A.toggleUnreadOnly = () => {
  S.ui.inboxUnread = !S.ui.inboxUnread;
  render();
};
A.openNotif = el => {
  const n = D().notifs.find(x => x.id === el.dataset.id);
  if (!n) return;
  if (!n.read) adjustUnreadCount(-1);
  n.read = true;
  save();
  if (n.task) {
    S.ui.drawerOpener = focusKey(el);
    A.openTask({ dataset: { id: n.task } });
  } else if (n.project) go('project', { id: n.project, tab: 'overview' });
};

/* search & palette */
A.openPalette = () => {
  if (S.ui.modals.length) return;
  S.ui.palOpener = focusKey(document.activeElement);
  S.ui.palette = { q: '', mode: 'cmd', scope: 'all', hl: 0 };
  S.ui.pop = null;
  render();
};
A.openSearch = () => {
  if (S.ui.modals.length) return;
  S.ui.palOpener = focusKey(document.activeElement);
  S.ui.palette = { q: '', mode: 'search', scope: 'all', hl: 0 };
  S.ui.pop = null;
  S.ui.mnav = false;
  render();
};
A.closePalette = () => {
  S.ui.palette = null;
  render();
};
A.palScope = el => {
  S.ui.palette.scope = el.dataset.v;
  S.ui.palette.hl = 0;
  render();
  $('#pal-in')?.focus();
};
IN.palQ = el => {
  const pl = S.ui.palette;
  if (!pl) return;
  pl.q = el.value;
  pl.hl = 0;
  if (pl.composing) return;
  render();
};
A.palRun = el => {
  const pl = S.ui.palette;
  const it = pl?._flat?.[+el.dataset.i];
  if (!it) return;
  if (!it.keepPalette) {
    S.ui.palette = null;
    render();
  }
  it.run();
};
IN.searchQ = el => {
  S.ui.searchQ = el.value;
  render();
};
A.setSearch = el => {
  S.ui.searchQ = el.dataset.q;
  render();
  $('#search-page-q')?.focus();
};
A.openSearchComment = el => {
  const t = task(el.dataset.id);
  if (!t) return;
  const cid = el.dataset.cid;
  S.ui.drawerTab = 'comments';
  A.openTask(el);
  if (!cid) return;
  const order = S.ui.threadOrder === 'oldest' ? 1 : -1;
  const cs = commentsOf(t.id).sort((a, b) => (a.at - b.at) * order);
  const idx = cs.findIndex(c => c.id === cid);
  const node = idx >= 0 ? $$('.drawer .cmt')[idx] : null;
  node?.scrollIntoView({ block: 'center' });
};

/* workspace, account, prototype controls */
A.switchWs = el => {
  const w = D().workspaces.find(x => x.id === el.dataset.v);
  S.ui.pop = null;
  D().ws = { name: w.name, url: w.name.toLowerCase().replace(/[^a-z0-9]+/g, ''), c: w.c, brand: !!w.brand };
  save();
  go('home');
  toast(`Switched to ${w.name}`);
};
A.shortcuts = () => {
  S.ui.palette = null;
  openModal({ type: 'shortcuts' });
};

A.retryOnline = async () => {
  if (S.ui.retryingSync) return;
  S.ui.retryingSync = true;
  render();
  try {
    if (await syncNow()) toast('Workspace synced.');
    else toast(S.ui.syncError || 'Sync has not finished yet.', { kind: 'err' });
  } finally {
    S.ui.retryingSync = false;
    render();
  }
};
A.demoToast = el => {
  const v = el.dataset.v;
  if (v === 'err') toast("Your changes couldn't be saved.", { kind: 'err', action: 'Try again', onAction: () => toast('Saved') });
  else if (v === 'retry') {
    toast('Retrying…', { kind: 'info', ms: 1200 });
    setTimeout(() => toast('Loaded successfully'), 1300);
  } else toast('Moved “Create homepage wireframes” to Review', { action: 'Undo', onAction: () => toast('Undone', { kind: 'info' }) });
};
A.demoConfirm = () =>
  confirmDlg({
    title: 'Archive Marketing Website?',
    body: 'The project will be hidden from the sidebar. You can restore it any time.',
    ok: 'Archive project',
    icon: 'archive',
    run: () => toast('This was a preview — nothing was archived', { kind: 'info' }),
  });
A.demoLoad = el => {
  el.classList.add('is-loading');
  setTimeout(() => {
    el.classList.remove('is-loading');
    toast('Loaded');
  }, 1400);
};
A.reloadPage = () => {
  S.ui.loading = true;
  render();
  setTimeout(() => {
    S.ui.loading = false;
    render();
  }, 1400);
};

/* modals */
A.closeModal = () => closeModal();
A.closeModalBg = (el, e) => {
  if (!e || e.detail > 1 || e.target !== el || S.ui.modalBgDown !== el) return;
  closeModal();
};
A.confirmOk = () => {
  const m = S.ui.modals[S.ui.modals.length - 1];
  if (!m) return;
  if (m.typeName && S.ui.confirmText !== m.typeName) return;
  S.ui.modals.pop();
  S.ui.confirmText = '';
  render();
  m.run && m.run();
};
IN.confirmText = el => {
  S.ui.confirmText = el.value;
  const m = S.ui.modals[S.ui.modals.length - 1];
  const b = $('.modal:last-of-type [data-a="confirmOk"]') || $$('[data-a="confirmOk"]').pop();
  if (b) b.disabled = el.value !== m.typeName;
};
A.promptSubmit = async () => {
  const m = S.ui.modals[S.ui.modals.length - 1];
  if (!m || m.type !== 'prompt' || m.busy) return;
  const raw = $('#prompt-in')?.value ?? m.value ?? '';
  m.value = raw;
  const v = raw.trim();
  const fail = msg => {
    if (!S.ui.modals.includes(m)) return;
    m.busy = false;
    m.error = typeof msg === 'string' && msg ? msg : 'Something went wrong. Try again.';
    render();
    $('#prompt-in')?.focus();
  };
  m.busy = true;
  m.error = '';
  render();
  let res;
  try {
    res = await m.run(v);
  } catch (err) {
    fail(err?.message || String(err));
    return;
  }
  if (res === false) {
    fail();
    return;
  }
  if (typeof res === 'string') {
    fail(res);
    return;
  }
  if (S.ui.modals[S.ui.modals.length - 1] !== m) return;
  S.ui.modals.pop();
  m.busy = false;
  m.error = '';
  render();
};
IN.promptInput = el => {
  const m = S.ui.modals[S.ui.modals.length - 1];
  if (!m || m.type !== 'prompt') return;
  m.value = el.value;
  if (m.error) {
    m.error = '';
    el.classList.remove('is-error');
    el.removeAttribute('aria-invalid');
    el.removeAttribute('aria-describedby');
    $('#prompt-err')?.remove();
  }
};

/* settings */
A.pickImport = () => {
  $('#import-workspace-file')?.click();
};
IN.prefToggle = el => {
  S.prefs[el.dataset.k] = el.checked;
  save();
};
IN.npToggle = el => {
  D().notifPrefs[el.dataset.k] = el.checked;
  save();
  toast('Notification preferences saved', { ms: 1500 });
};
IN.prefSel = el => {
  const k = el.dataset.k;
  S.prefs[k] = k === 'weekStart' ? +el.value : el.value;
  save();
  render();
  toast('Preference saved', { ms: 1500 });
};
A.wsColor = el => {
  D().ws.c = el.dataset.v;
  save();
  render(true);
};
A.saveWorkspace = () => {
  const n = $('#ws-name').value.trim();
  const u = n.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  if (!n) {
    toast("Workspace name can't be empty", { kind: 'err' });
    return;
  }
  loadingBtn('ws-save', 600, () => {
    if (
      mutate(() => {
        const old = D().ws.name;
        D().ws.name = n;
        D().ws.url = u || D().ws.url;
        const w = D().workspaces.find(x => x.name === old);
        if (w) w.name = n;
      })
    )
      toast('Workspace settings saved');
  });
};
A.delWorkspace = () =>
  confirmDlg({
    title: `Delete ${D().ws.name}?`,
    body: 'Every project, task, file, and comment in this workspace will be permanently deleted for all members.',
    ok: 'Delete workspace',
    danger: true,
    typeName: D().ws.name,
    run: () => {
      S.data = seed();
      S.views = {};
      save();
      go('home');
      toast('Workspace deleted. The starter workspace was restored.', { kind: 'info', ms: 5000 });
    },
  });
A.avColor = el => {
  me().c = el.dataset.v;
  save();
  render(true);
};
A.saveProfile = () => {
  const n = $('#pf-name').value.trim();
  if (!n) {
    S.ui.errors.pname2 = null;
    toast('Enter your name', { kind: 'err' });
    $('#pf-name')?.focus();
    return;
  }
  S.ui.errors.pname2 = null;
  const tt = $('#pf-title').value.trim();
  loadingBtn('pf-save', 600, () => {
    if (
      mutate(() => {
        S.prefs.name = n;
        S.prefs.title = tt;
        me().name = n;
        me().title = tt;
      })
    )
      toast('Profile updated');
  });
};
