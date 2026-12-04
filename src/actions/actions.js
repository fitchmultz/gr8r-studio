/* =====================================================================
   ACTIONS · INPUT HANDLERS · DRAG & DROP · KEYBOARD · INIT
   ===================================================================== */
import { $, $$, TODAY, addD, dOff, esc, fmtDate, iso, parse, uid } from '../core/utils.js';
import { PR, PSTAT, isClosedStatus } from '../core/constants.js';
import { seed } from '../data/seed.js';
import {
  D,
  DEFAULT_PREFS,
  S,
  adjustUnreadCount,
  allTasks,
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
  duplicateProject as domainDuplicateProject,
  duplicateTask as domainDuplicateTask,
  makeProjectKey,
  nextTaskKey,
  releaseTask as domainReleaseTask,
  removeMember as domainRemoveMember,
  removeSubtask as domainRemoveSubtask,
  toggleReaction as domainToggleReaction,
  updateDoc as domainUpdateDoc,
  updateLabel as domainUpdateLabel,
  updateProject as domainUpdateProject,
  updateSubtask as domainUpdateSubtask,
} from '../core/domain.js';
import { isSyncEnabled, loadMoreFeed, markAllInboxReadRemote, uploadBlobToServer } from '../core/sync.js';
import { htmlToMarkdown, markdownToHtml } from '../core/markdown.js';
import { fileType, formatAgentLabel, fsize } from '../ui/helpers.js';
import { effectiveDark } from '../core/theme.js';
import { mutate, toast } from '../ui/toast.js';
import { autosize, buildRouteHash, focusKey, fxSet, go, render, syncHashToState } from '../shell/render.js';
import { viewOf } from '../shell/view-engine.js';
import { TEMPLATES, closeModal, openModal } from '../overlays/modals.js';
import { closePop, openPop, tgt } from '../overlays/popovers.js';

export const A = {},
  IN = {},
  KEY = {},
  DBL = {},
  BLUR = {};

export { RECUR_DAYS };

/* ---------- task mutations ---------- */
export function nextKey(p) {
  return nextTaskKey(D(), p);
}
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
export function updateTask(id, patch) {
  if (id === '__form') {
    Object.assign(S.ui.form, patch);
    render();
    return;
  }
  const t = task(id);
  if (!t) return;
  let msgs = [];
  if (
    mutate(() => {
      msgs = applyPatch(t, patch);
    })
  )
    msgs.forEach(m => toast(m, { kind: 'info' }));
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
// Team deletion lives in actions/teams.js. It changes only the team record and
// the team field on its members and projects.
export function snapshot() {
  const finish = captureUndo({ teams: () => true, members: () => ['team'], projects: () => ['team'] });
  let undo;
  queueMicrotask(() => {
    undo = renderUndo(finish());
  });
  return () => undo?.();
}
export function restore(undo) {
  undo();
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
A.pop = el => {
  const d = el.dataset;
  const p = S.ui.pop;
  if (p && p.type === d.pop && p.id === d.id && p.key === d.key && p.i == (d.i != null ? +d.i : undefined) && p.field === d.field) {
    closePop();
    return;
  }
  openPop(el);
};
A.ctxBtn = el => {
  const r = el.getBoundingClientRect();
  const d = el.dataset;
  const p = S.ui.pop;
  if (p && p.type === 'ctx' && p.id === d.id && p.ctx === d.ctx) {
    closePop();
    return;
  }
  S.ui.pop = { type: 'ctx', ctx: d.ctx, id: d.id, key: d.key, vid: d.vid, x: r.left, y: r.bottom + 4, top: r.top, w: r.width };
  render();
};
A.popPick = el => {
  const p = S.ui.pop;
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
    if (t.start && t.start > v) patch.start = v;
  }
  updateTask(p.id, patch);
};
A.popToggleLabel = el => {
  const p = S.ui.pop;
  const t = tgt(p);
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
A.setNewLabelColor = el => {
  S.ui.newLabelColor = el.dataset.v;
  render();
};
A.createLabelSetting = () => {
  const input = $('#set-lbl-name');
  const name = (input?.value || '').trim();
  if (!name) return;
  let created = null;
  try {
    if (
      mutate(() => {
        const chosenColor = S.ui.newLabelColor;
        created = domainCreateLabel(D(), { name, color: chosenColor });
        S.ui.newLabelColor = null;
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
      if (!next || next === cur.name) return;
      try {
        if (mutate(() => domainUpdateLabel(D(), cur.id, { name: next }))) toast(`Renamed label to “${next}”`);
      } catch (err) {
        toast(err.message, { kind: 'err' });
      }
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
  const t = task(p.id);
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
  if (type === 'date') S.ui.pop.m = iso(TODAY);
  render();
};
A.ctxStatus = ctxTo('status');
A.ctxAssign = ctxTo('assignee');
A.ctxPrio = ctxTo('priority');
A.ctxMove = ctxTo('project');
A.ctxRole = ctxTo('role');

/* ---------- tasks ---------- */
A.openTask = el => {
  const id = el.dataset.id;
  if (!task(id)) return;
  if (!canSee(proj(task(id).project))) {
    toast("You don't have access to that task", { kind: 'err' });
    return;
  }
  if (!S.ui.drawer || !document.activeElement?.closest?.('.drawer')) S.ui.drawerOpener = el.isConnected ? focusKey(el) : S.ui.drawerOpener;
  S.ui.drawer = id;
  S.ui.drawerFull = S.prefs.openTasks === 'full' || (S.ui.drawerFull && S.ui.drawer === id);
  S.ui.pop = null;
  S.ui.palette = null;
  S.ui.modals = [];
  S.ui.mention = null;
  S.ui.subOpen = null;
  S.ui.drawerTab = S.ui.drawerTab || 'comments';
  render();
  const dr = $('.drawer');
  if (dr && !dr.contains(document.activeElement)) dr.focus({ preventScroll: true });
};
A.closeDrawer = () => {
  S.ui.drawer = null;
  S.ui.drawerFull = false;
  S.ui.subOpen = null;
  if (location.hash.startsWith('#/task/')) syncHashToState(true);
  render();
};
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
  if (!wasClosed && !S.ui.offline) toast(`Completed “${t.title}”`, { action: 'Undo', onAction: () => updateTask(t.id, { status: t.prevStatus || 'todo' }) });
};
A.cancelTask = el => {
  const t = task(el.dataset.id);
  if (!t || t.status === 'canceled') return;
  const prev = t.status;
  S.ui.pop = null;
  updateTask(t.id, { status: 'canceled' });
  if (!S.ui.offline) toast(`Canceled “${t.title}”`, { action: 'Undo', onAction: () => updateTask(t.id, { status: prev }) });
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
          ? buildRouteHash('project', { id: f.project, tab: 'files' })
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
  if (S.ui.drawer === t.id) S.ui.drawer = null;
  mutate(() => {
    applyTaskPatch(D(), t, { archived: true }, { by: D().me });
  });
  toast(`Archived “${t.title}”`, { action: 'Undo', onAction: renderUndo(finish()) });
};
export function deleteTasks(ids) {
  const set = new Set(ids);
  domainDeleteTasks(D(), ids);
  if (set.has(S.ui.drawer)) S.ui.drawer = null;
  ids.forEach(i => S.ui.sel.delete(i));
}
A.delTask = el => {
  const t = task(el.dataset.id);
  S.ui.pop = null;
  if (!t) return;
  const run = () => {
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
  S.ui.form = {
    title: t.title,
    desc: htmlToMarkdown(t.desc),
    project: t.project,
    parent: t.parent || null,
    status: t.status,
    assignee: mem(t.assignee)?.id || null,
    priority: t.priority,
    due: t.due,
    start: t.start,
    labels: [...t.labels],
    subtasks: t.subtasks.map(s => ({ ...s, assignee: mem(s.assignee)?.id || null })),
    files: [],
    recur: t.recur,
    more: false,
  };
  S.ui.errors = {};
  openModal({ type: 'task', edit: t.id });
};
A.newTask = el => {
  const d = el?.dataset || {};
  const pid =
    d.project ||
    curProjectId() ||
    projectFromKey(S.ui.composer?.ctx) ||
    (S.ui.drawer && task(S.ui.drawer)?.project) ||
    visibleProjects().find(p => canSee(p) && p.status !== 'complete')?.id;
  S.ui.form = {
    title: '',
    desc: '',
    project: canSee(proj(pid)) ? pid : 'p1',
    parent: d.parent || null,
    status: 'todo',
    assignee: d.assignee || D().me,
    priority: 'medium',
    due: d.due || null,
    start: null,
    labels: [],
    subtasks: [],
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
  if (!title) {
    S.ui.errors.title = 'Give the task a name';
    render();
    $('#f-title')?.focus();
    return;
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
    if (
      !mutate(() => {
        applyPatch(t, base);
        if (f.desc !== htmlToMarkdown(t.desc)) t.desc = markdownToHtml(f.desc);
      })
    )
      return;
    S.ui.modals.pop();
    if (rawFiles.length) handleFiles(rawFiles, { project: t.project, task: t.id });
    render();
    toast('Changes saved');
    return;
  }
  let t;
  if (
    !mutate(() => {
      t = createTask({ ...base, descHtml: markdownToHtml(f.desc) });
    })
  )
    return;
  if (rawFiles.length) handleFiles(rawFiles, { project: t.project, task: t.id });
  if (f.more) {
    Object.assign(f, { title: '', desc: '', subtasks: [], files: [] });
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
  f.project = f.project || projectFromKey(c.ctx) || curProjectId() || 'p1';
  if (c.ctx === 'mytasks') f.assignee = D().me;
  mutate(() => createTask(f));
  setTimeout(() => $('#composer-in')?.focus(), 0);
};
KEY.commitTitle = el => DBL._commitTitle(el);
DBL.editTitle = el => {
  const row = el.closest('[data-task-row]');
  if (!row) return;
  S.ui.drawer = null;
  S.ui.editCell = { id: row.dataset.taskRow, f: 'title' };
  render();
  const i = $('#edit-title');
  if (i) {
    i.focus();
    i.select();
  }
};
DBL._commitTitle = el => {
  const c = S.ui.editCell;
  if (!c) return;
  S.ui.editCell = null;
  const v = el.value.trim();
  if (v && v !== task(c.id).title) updateTask(c.id, { title: v });
  else render();
};
DBL.editCell = el => {
  S.ui.drawer = null;
  S.ui.editCell = { id: el.dataset.id || el.closest('[data-id]').dataset.id, f: el.dataset.f };
  render();
  const i = $('#edit-cell');
  if (i) {
    i.focus();
    i.select();
  }
};
A.editCell = el => DBL.editCell(el);
KEY.commitCell = el => {
  const c = S.ui.editCell;
  if (!c) return;
  S.ui.editCell = null;
  const v = el.value.trim();
  if (c.f === 'title' && !v) {
    render();
    return;
  }
  updateTask(c.id, { [c.f]: v || null });
};
BLUR.commitCell = el => KEY.commitCell(el);
BLUR.commitTitle = el => DBL._commitTitle(el);
BLUR.commitDrawerTitle = el => {
  const t = task(el.dataset.id);
  const v = el.value.trim();
  if (t && v && v !== t.title) updateTask(t.id, { title: v });
};
KEY.blur = el => el.blur();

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
  mutate(() => {
    domainRemoveSubtask(D(), t, el.dataset.sid);
  });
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
  const f = t.attachments.find(a => a.id === el.dataset.aid);
  const localUrl = S.ui.localPreviews?.[el.dataset.aid];
  if (localUrl) {
    URL.revokeObjectURL(localUrl);
    delete S.ui.localPreviews[el.dataset.aid];
  }
  mutate(() => {
    t.attachments = t.attachments.filter(a => a.id !== el.dataset.aid);
    const stillUsed = D().tasks.some(ot => ot.id !== t.id && (ot.attachments || []).some(a => a.id === el.dataset.aid));
    if (!stillUsed) {
      D().files = (D().files || []).filter(x => x.id !== el.dataset.aid);
    }
    logAct('removed a file from', t);
  });
  toast(`Removed ${f.name}`);
};
A.filePreview = el => {
  const t = task(el.dataset.tid);
  const f = t.attachments.find(a => a.id === el.dataset.aid);
  openModal({ type: 'filePreview', file: f, tid: t.id });
};
A.previewFile = el => {
  const f = D().files.find(x => x.id === el.dataset.id);
  S.ui.pop = null;
  if (f) openModal({ type: 'filePreview', file: f, tid: f.task });
};
export function handleFiles(files, ctx) {
  if (!files || !files.length) return;
  if (S.ui.offline) {
    toast("Upload failed — you're offline.", { kind: 'err', action: 'Try again', onAction: () => {} });
    return;
  }
  S.ui.uploads = S.ui.uploads || [];
  [...files].forEach(file => {
    const up = { id: uid('u'), name: file.name, size: fsize(file.size), project: ctx.project, task: ctx.task, pct: 0 };
    S.ui.uploads.push(up);
    if (isSyncEnabled()) {
      up.pct = 35;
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
      return;
    }
    const iv = setInterval(() => {
      up.pct = Math.min(100, up.pct + 9 + Math.round(Math.random() * 22));
      const bar = document.getElementById('upbar-' + up.id),
        pc = document.getElementById('upct-' + up.id);
      if (bar) bar.style.setProperty('--p', up.pct / 100);
      if (pc) pc.textContent = up.pct + '%';
      if (up.pct >= 100) {
        clearInterval(iv);
        S.ui.uploads = S.ui.uploads.filter(x => x !== up);
        let rec = null;
        mutate(() => {
          rec = attachFileRecord(D(), {
            name: up.name,
            type: fileType(up.name),
            size: up.size,
            sizeBytes: file.size,
            mime: file.type || undefined,
            project: up.project,
            task: up.task || null,
          });
        });
        if (rec && file.type?.startsWith('image/')) {
          S.ui.localPreviews = S.ui.localPreviews || {};
          S.ui.localPreviews[rec.id] = URL.createObjectURL(file);
        }
        toast(`Uploaded ${up.name}`);
      }
    }, 220);
  });
  render();
}
IN.uploadFiles = el => {
  handleFiles(el.files, { project: el.dataset.project, task: el.dataset.task });
  el.value = '';
};

/* comments */
IN.draft = el => {
  const id = el.dataset.id;
  S.ui.drafts[id] = el.value;
  const before = el.value.slice(0, el.selectionStart);
  const m = before.match(/(?:^|\s)@([A-Za-z]*)$/);
  const prev = JSON.stringify(S.ui.mention);
  S.ui.mention = m ? { tid: id, q: m[1] } : null;
  if (prev !== JSON.stringify(S.ui.mention)) render();
  if (el.dataset.autosize != null) autosize(el);
};
A.pickMention = el => {
  const id = el.dataset.id;
  const d = S.ui.drafts[id] || '';
  S.ui.drafts[id] = d.replace(/@([A-Za-z]*)$/, '@' + el.dataset.name + ' ');
  S.ui.mention = null;
  render();
  const ta = $('#d-cmt');
  if (ta) {
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }
};
A.insertAt = el => {
  const id = el.dataset.id;
  const d = S.ui.drafts[id] || '';
  S.ui.drafts[id] = d + (d && !d.endsWith(' ') ? ' @' : '@');
  S.ui.mention = { tid: id, q: '' };
  render();
  const ta = $('#d-cmt');
  if (ta) {
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }
};
KEY.postComment = el => A.postComment(el);
A.postComment = el => {
  const id = el.dataset.id;
  const txt = (S.ui.drafts[id] || '').trim();
  if (!txt) {
    $('#d-cmt, #inbox-reply')?.focus();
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

/* rich text description */
document.addEventListener('mousedown', e => {
  const b = e.target.closest('[data-cmd]');
  if (!b) return;
  e.preventDefault();
  const [cmd, arg] = b.dataset.cmd.split(':');
  if (cmd === 'createLink') {
    const s = String(getSelection());
    if (/^https?:\/\//.test(s)) document.execCommand('createLink', false, s);
    else toast('Select a URL starting with https:// to turn it into a link', { kind: 'info' });
  } else document.execCommand(cmd, false, arg ? `<${arg}>` : null);
  const ed = $('#d-desc');
  if (ed) {
    const t = task(ed.dataset.rte);
    t.desc = ed.innerHTML;
    save();
  }
});
document.addEventListener('input', e => {
  const ed = e.target.closest?.('[data-rte]');
  if (!ed) return;
  const t = task(ed.dataset.rte);
  if (t) {
    t.desc = ed.innerHTML;
    t.updated = Date.now();
    save();
  }
});

/* selection & bulk */
A.selRow = el => {
  const id = el.dataset.id;
  S.ui.sel.has(id) ? S.ui.sel.delete(id) : S.ui.sel.add(id);
  render();
};
A.selAll = el => {
  const ids = $$('[data-task-row]', el.closest('.tlist')).map(r => r.dataset.taskRow);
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
  let v = el.dataset.v || null;
  const ids = [...S.ui.sel];
  S.ui.pop = null;
  if (mutate(() => ids.forEach(id => applyPatch(task(id), { [f]: v })))) toast(`Updated ${ids.length} task${ids.length > 1 ? 's' : ''}`);
};
A.bulkDelete = () => {
  const ids = [...S.ui.sel];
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
  if (S.ui.justResized) return;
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
  const k = 'p:' + el.dataset.id;
  openModal({ type: 'saveView', pid: el.dataset.id, nf: viewOf(k).filters.length });
};
A.saveViewSubmit = () => {
  const m = S.ui.modals[S.ui.modals.length - 1];
  const name = $('#sv-name').value.trim() || 'Untitled view';
  const type = $('#sv-type').value;
  const sv = { id: uid('v'), project: m.pid, name, type, filters: JSON.parse(JSON.stringify(viewOf('p:' + m.pid).filters)) };
  D().savedViews.push(sv);
  save();
  S.ui.modals.pop();
  go('project', { id: m.pid, tab: 'v:' + sv.id }, { tab: true });
  toast(`Saved view “${name}”`);
};
A.renameView = el => {
  const v = D().savedViews.find(x => x.id === el.dataset.id);
  S.ui.pop = null;
  openModal({
    type: 'prompt',
    title: 'Rename view',
    label: 'View name',
    value: v.name,
    run: val => {
      if (val) {
        v.name = val;
        save();
      }
    },
  });
};
A.delView = el => {
  const v = D().savedViews.find(x => x.id === el.dataset.id);
  S.ui.pop = null;
  D().savedViews = D().savedViews.filter(x => x !== v);
  save();
  if (S.ui.params.tab === 'v:' + v.id) go('project', { id: v.project, tab: 'list' }, { tab: true });
  else render();
  toast(`Deleted view “${v.name}”`);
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
  const pid = projectFromKey(key);
  return (pid ? tasksOf(pid) : allTasks()).filter(t => t.status === st);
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
  const finish = captureUndo({ tasks: t => ts.includes(t) && ['archived', 'archivedAt'] });
  if (
    mutate(() =>
      ts.forEach(t => {
        t.archived = true;
        t.archivedAt = Date.now();
      }),
    )
  )
    toast(`Archived ${ts.length} ${colId === 'canceled' ? 'canceled' : 'completed'} tasks`, { action: 'Undo', onAction: renderUndo(finish()) });
};
A.colSortPrio = el => {
  const ts = colTasks(S.ui.pop.key, el.dataset.id).sort((a, b) => PR[b.priority].w - PR[a.priority].w);
  const base = Math.min(...ts.map(t => t.order));
  S.ui.pop = null;
  mutate(() => ts.forEach((t, i) => (t.order = base + i * 0.001)));
};

/* calendar & timeline */
A.calNav = el => {
  const d = +el.dataset.d;
  const cur = parse(S.ui.calDate);
  S.ui.calDate = d === 0 ? iso(TODAY) : S.ui.calMode === 'month' ? iso(new Date(cur.getFullYear(), cur.getMonth() + d, 1)) : iso(addD(cur, d * 7));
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
  S.ui.projQ = '';
  S.ui.projStatus = 'all';
  render();
};
A.newProject = () => {
  S.ui.pform = { name: '', desc: '', icon: 'folder', color: 'indigo', team: me().team, lead: D().me, due: dOff(30), tmpl: 'blank' };
  S.ui.errors = {};
  S.ui.pop = null;
  openModal({ type: 'project' });
};
A.editProject = el => {
  const p = proj(el.dataset.id);
  S.ui.pop = null;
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
export function makeKey(name) {
  return makeProjectKey(D(), name);
}
export function createProject(f, tmplId) {
  const tm = TEMPLATES.find(t => t.id === tmplId);
  return domainCreateProject(D(), f, { by: D().me, starterTasks: tm?.tasks || [] });
}
A.submitProject = () => {
  const m = S.ui.modals[S.ui.modals.length - 1];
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
  S.ui.pop = null;
  let n;
  mutate(() => {
    n = domainDuplicateProject(D(), p, { by: D().me });
  });
  toast(`Duplicated ${p.name}`, { action: 'Open', onAction: () => go('project', { id: n.id }) });
};
A.archiveProject = el => {
  const p = proj(el.dataset.id);
  S.ui.pop = null;
  confirmDlg({
    title: `Archive ${p.name}?`,
    body: 'The project will be hidden from the sidebar and project lists. Tasks, files, and comments are kept, and you can restore it from Settings → Projects.',
    ok: 'Archive project',
    icon: 'archive',
    run: () => {
      const finish = captureUndo({ projects: isId(p.id), tasks: t => t.project === p.id && (t.claimedAt || t.claimedBy) && ['claimedAt', 'claimedBy'] });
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
  mutate(() => {
    domainUpdateProject(D(), p, { archived: false }, { by: D().me });
  });
  toast(`Restored ${p.name}`);
};
A.delProject = el => {
  const p = proj(el.dataset.id);
  S.ui.pop = null;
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
      if (
        mutate(() => {
          deleteTasks(ids);
          domainDeleteProject(D(), p);
        })
      ) {
        if (S.ui.route === 'project' && S.ui.params.id === p.id) go('projects');
        toast(`Deleted ${p.name}`, { action: 'Undo', onAction: renderUndo(finish()) });
      }
    },
  });
};
A.requestAccess = el => {
  const p = proj(el.dataset.id);
  toast(`Access requested. We'll notify you when ${mem(p?.lead)?.name || 'the owner'} responds.`);
};

/* sharing & invites */
A.share = el => {
  const id = el.dataset.id || curProjectId();
  S.ui.shareQ = '';
  S.ui.pop = null;
  openModal({ type: 'share', id });
};
IN.shareQ = el => {
  S.ui.shareQ = el.value;
  render();
};
A.shareAdd = el => {
  const p = proj(el.dataset.id);
  const m = mem(el.dataset.mid);
  mutate(() => {
    p.members.push(m.id);
  });
  S.ui.shareQ = '';
  render();
  toast(`${m.name} can now edit ${p.name}`);
};
A.shareInvite = () => {
  const m = S.ui.modals[S.ui.modals.length - 1];
  const p = proj(m.id);
  const v = ($('#share-in')?.value || '').trim();
  const perm = $('#share-perm')?.value;
  if (!v) {
    $('#share-in')?.focus();
    return;
  }
  const ex = D().members.find(x => x.email.toLowerCase() === v.toLowerCase() || x.name.toLowerCase() === v.toLowerCase());
  if (ex) {
    if (!p.members.includes(ex.id))
      mutate(() => {
        p.members.push(ex.id);
        p.perms = p.perms || {};
        p.perms[ex.id] = perm;
      });
    S.ui.shareQ = '';
    render();
    toast(`Shared with ${ex.name}`);
    return;
  }
  if (!/^\S+@\S+\.\S+$/.test(v)) {
    toast('Enter a valid email address, like name@company.com', { kind: 'err' });
    return;
  }
  const nm = v
    .split('@')[0]
    .replace(/[._-]+/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase());
  mutate(() => {
    const id = uid('m');
    D().members.push({ id, name: nm, email: v, role: 'Guest', team: p.team, title: 'Guest', c: '#6B7280', status: 'invited', last: null, tz: '—' });
    p.members.push(id);
    p.perms = p.perms || {};
    p.perms[id] = perm;
  });
  S.ui.shareQ = '';
  render();
  toast(`Invitation sent to ${v}`);
};
IN.sharePerm = el => {
  const p = proj(el.dataset.id);
  const mid = el.dataset.mid;
  if (el.value === '__remove') {
    const finish = captureUndo({ projects: r => r.id === p.id && ['members'] });
    mutate(() => {
      p.members = p.members.filter(x => x !== mid);
    });
    toast(`Removed ${mem(mid).name}`, { action: 'Undo', onAction: renderUndo(finish()) });
  } else {
    mutate(() => {
      p.perms = p.perms || {};
      p.perms[mid] = el.value;
    });
    toast(`${mem(mid).name}: ${el.value}`, { ms: 1800 });
  }
};
IN.shareAccess = el => {
  const p = proj(el.dataset.id);
  mutate(() => {
    p.access = el.value;
  });
};
A.viewProfile = el => go('member', { id: el.dataset.id });
A.assignToMember = el => {
  S.ui.pop = null;
  A.newTask({ dataset: { assignee: el.dataset.id } });
};
A.removeMember = el => {
  const m = mem(el.dataset.id);
  S.ui.pop = null;
  const n = allTasks().filter(t => t.assignee === m.id && !isClosedStatus(t.status)).length;
  confirmDlg({
    title: `Remove ${m.name}?`,
    body: `${esc(m.name)} will lose access to ${esc(D().ws.name)} immediately.${n ? ` Their <b>${n} open task${n > 1 ? 's' : ''}</b> will become unassigned.` : ''}`,
    ok: 'Remove member',
    danger: true,
    icon: 'user-minus',
    run: () => {
      const finish = captureUndo({
        members: isId(m.id),
        tasks: t => (t.assignee === m.id || t.subtasks?.some(s => s.assignee === m.id)) && ['assignee', 'subtasks'],
        projects: p => (p.lead === m.id || p.members?.includes(m.id)) && ['lead', 'members'],
        notifs: n => n.by === m.id && ['by'],
        files: f => f.by === m.id && ['by'],
        docs: d => (d.by === m.id || d.updatedBy === m.id) && ['by', 'updatedBy'],
      });
      if (
        mutate(() => {
          domainRemoveMember(D(), m);
        })
      ) {
        if (S.ui.route === 'member') go('members');
        toast(`Removed ${m.name}`, { action: 'Undo', onAction: renderUndo(finish()) });
      }
    },
  });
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
  const f = D().files.find(x => x.id === el.dataset.id);
  S.ui.pop = null;
  openModal({
    type: 'prompt',
    title: 'Rename file',
    label: 'File name',
    value: f.name,
    run: v => {
      if (v)
        mutate(() => {
          f.name = v;
          f.type = fileType(v);
        });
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
  const f = D().files.find(x => x.id === el.dataset.id);
  S.ui.pop = null;
  confirmDlg({
    title: 'Delete file?',
    body: `<b>${esc(f.name)}</b> will be removed from the project${f.task ? ' and its task' : ''}.`,
    ok: 'Delete file',
    danger: true,
    run: () => {
      const finish = captureUndo({ files: isId(f.id), tasks: t => t.id === f.task && ['attachments'] });
      if (
        mutate(() => {
          D().files = D().files.filter(x => x !== f);
          if (f.task && task(f.task)) task(f.task).attachments = task(f.task).attachments.filter(a => a.id !== f.id && (a.id || a.name !== f.name));
        })
      )
        toast(`Deleted ${f.name}`, { action: 'Undo', onAction: renderUndo(finish()) });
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
      if (!title) return;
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
        render();
        setTimeout(() => $('#doc-body')?.focus(), 0);
      }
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
  if (next !== doc.title) mutate(() => domainUpdateDoc(D(), doc.id, { title: next }));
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
A.markAllRead = () => {
  const n = unreadNotifCount();
  const windowUnread = D().notifs.filter(x => !x.read).length;
  D().notifs.forEach(x => (x.read = true));
  if ('unreadInboxCount' in D()) D().unreadInboxCount = 0;
  if (isSyncEnabled() && n > windowUnread) {
    if (windowUnread) save();
    markAllInboxReadRemote();
  } else {
    save();
  }
  render();
  if (n) toast("You're all caught up.");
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
  if (n.task) A.openTask({ dataset: { id: n.task } });
  else if (n.project) go('project', { id: n.project, tab: 'overview' });
};

/* search & palette */
A.openPalette = () => {
  S.ui.palOpener = focusKey(document.activeElement);
  S.ui.palette = { q: '', mode: 'cmd', scope: 'all', hl: 0 };
  S.ui.pop = null;
  render();
};
A.openSearch = () => {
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
  S.ui.palette.q = el.value;
  S.ui.palette.hl = 0;
  render();
};
A.palRun = el => {
  const it = S.ui.palette?._flat?.[+el.dataset.i];
  if (!it) return;
  S.ui.palette = null;
  render();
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
  S.ui.pop = null;
  S.ui.palette = null;
  openModal({ type: 'shortcuts' });
};

A.toggleOffline = () => {
  S.ui.offline = !S.ui.offline;
  S.ui.pop = null;
  render();
  toast(S.ui.offline ? 'Offline mode on — edits will fail to save' : 'Back online', { kind: S.ui.offline ? 'err' : 'ok' });
};
A.retryOnline = el => {
  el.classList.add('is-loading');
  setTimeout(() => {
    S.ui.offline = false;
    render();
    toast('Reconnected. All changes are synced.');
  }, 700);
};
A.resetDemo = () => {
  S.ui.pop = null;
  confirmDlg({
    title: 'Reset demo data?',
    body: 'All projects, tasks, and settings in this browser go back to the original sample workspace.',
    ok: 'Reset data',
    danger: true,
    icon: 'rotate-ccw',
    run: () => {
      S.data = seed();
      S.views = {};
      S.prefs = { ...DEFAULT_PREFS, theme: S.prefs.theme };
      S.ui.drawer = null;
      save();
      go('home');
      toast('Demo data restored');
    },
  });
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
  if (e.target === el) closeModal();
};
A.confirmOk = () => {
  const m = S.ui.modals[S.ui.modals.length - 1];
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
A.promptSubmit = () => {
  const m = S.ui.modals[S.ui.modals.length - 1];
  const v = $('#prompt-in').value.trim();
  S.ui.modals.pop();
  render();
  m.run(v);
};
IN.noop = () => {};

/* settings */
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
  render();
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
  render();
};
A.saveProfile = () => {
  const n = $('#pf-name').value.trim();
  if (!n) {
    S.ui.errors.pname2 = 'Enter your name';
    render();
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
