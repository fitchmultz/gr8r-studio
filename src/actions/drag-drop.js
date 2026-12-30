/* ---------- drag & drop ---------- */
import { $, $$, addD, dOff, diffD, fmtDate, iso, parse } from '../core/utils.js';
import { PR, ST } from '../core/constants.js';
import { D, S, proj, save, task } from '../core/store.js';
import { mutate, toast } from '../ui/toast.js';
import { fxSet, render } from '../shell/render.js';
import { viewOf } from '../shell/view-engine.js';
import { manualColumn } from '../views/board.js';
import { applyPatch, handleFiles, updateTask } from './actions.js';

let DRAG = null;
function clearTarget() {
  DRAG?.target?.classList.remove('over', 'drop-before', 'drop-after');
  if (DRAG) DRAG.target = null;
  $('.drop-line')?.remove();
}
function clearDropMarks() {
  clearTarget();
  DRAG?.source.classList.remove('dragging');
  DRAG = null;
  $$('.dropzone.over,.drawer.over').forEach(x => x.classList.remove('over'));
}
function between(prev, next, dir) {
  if (prev && next) return (prev.order + next.order) / 2;
  return prev ? prev.order + dir : next ? next.order - dir : 0;
}
function moveCard(d, target) {
  const t = task(d.id);
  const { key, dropCol: status } = target.dataset;
  if (!t || !Object.hasOwn(ST, status)) return;
  const moved = t.status !== status;
  const patch = moved ? { status } : {};
  if (manualColumn(key, status)) {
    const cards = $$('[data-drag-card]', target).filter(c => c !== d.source);
    const i = d.before ? cards.indexOf(d.before) : cards.length;
    if (cards.length) patch.order = between(task(cards[i - 1]?.dataset.dragCard), task(cards[i]?.dataset.dragCard), S.views[key].sort.dir);
  }
  fxSet({ moved: t.id });
  mutate(() => applyPatch(t, patch));
  if (moved) toast(`Moved “${t.title}” to ${ST[status].name}`, { ms: 2200 });
}
document.addEventListener('dragstart', e => {
  const card = e.target.closest?.('[data-drag-card]'),
    row = e.target.closest?.('[data-drag-row]'),
    cal = e.target.closest?.('[data-drag-cal]');
  const el = card || row || cal;
  if (!el) return;
  const source = row ? row.closest('.trow') : el;
  if (!source || !e.dataTransfer) return;
  DRAG = { source, type: card ? 'card' : row ? 'row' : 'cal', id: source.dataset.id };
  e.dataTransfer.effectAllowed = 'move';
  try {
    e.dataTransfer.setData('text/plain', DRAG.id);
  } catch {
    /* not supported here; safe to skip */
  }

  if (row)
    try {
      e.dataTransfer.setDragImage(source, 20, 18);
    } catch {
      /* not supported here; safe to skip */
    }
  S.ui.pop = null;
  setTimeout(() => {
    if (DRAG?.source === source) source.classList.add('dragging');
  }, 0);
});
document.addEventListener('dragend', clearDropMarks);
document.addEventListener('dragover', e => {
  const hasFiles = e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
  if (hasFiles) {
    const dz = e.target.closest?.('[data-dropzone],[data-dropzone-task],.drawer');
    if (dz) {
      e.preventDefault();
      $$('.dropzone.over').forEach(x => x !== dz && x.classList.remove('over'));
      dz.classList?.add('over');
    }
    return;
  }
  if (!DRAG) return;
  if (DRAG.type === 'card') {
    const col = e.target.closest('[data-drop-col]');
    const body = col?.querySelector('[data-col-body]');
    if (!col || !body || !DRAG.source.closest('.board')?.contains(col)) return clearTarget();
    const manual = manualColumn(col.dataset.key, col.dataset.dropCol);
    if (!manual && col.contains(DRAG.source)) return clearTarget();
    e.preventDefault();
    if (DRAG.target !== col) clearTarget();
    DRAG.target = col;
    col.classList.add('over');
    if (!manual) return;
    const before = $$('[data-drag-card]', body).find(c => {
      const r = c.getBoundingClientRect();
      return c !== DRAG.source && e.clientY < r.top + r.height / 2;
    });
    const line = $('.drop-line') || document.createElement('div');
    line.className = 'drop-line';
    const ref = before || $('.addcard, .composer', body);
    if (line.parentNode !== body || line.nextSibling !== ref) body.insertBefore(line, ref);
    DRAG.before = before;
  } else if (DRAG.type === 'row') {
    const row = e.target.closest('.trow[data-task-row]');
    if (!row || row === DRAG.source || !DRAG.source.closest('.tlist')?.contains(row)) return clearTarget();
    const v = viewOf(row.dataset.lkey);
    if (v.group === 'due' && row.dataset.group !== DRAG.source.dataset.group && !['today', 'nodate'].includes(row.dataset.group)) return clearTarget();
    e.preventDefault();
    const r = row.getBoundingClientRect();
    const before = e.clientY < r.top + r.height / 2;
    clearTarget();
    row.classList.add(before ? 'drop-before' : 'drop-after');
    DRAG.target = row;
    DRAG.before = before;
  } else if (DRAG.type === 'cal') {
    const day = e.target.closest('[data-drop-day]');
    if (!day) return clearTarget();
    e.preventDefault();
    if (DRAG.target !== day) clearTarget();
    day.classList.add('over');
    DRAG.target = day;
  }
});
document.addEventListener('dragleave', e => {
  const target = DRAG?.target;
  if (target?.contains(e.target) && !target.contains(e.relatedTarget)) clearTarget();
  const dz = e.target.closest?.('.dropzone,.drawer');
  if (dz && !dz.contains(e.relatedTarget)) dz.classList.remove('over');
});
document.addEventListener('drop', e => {
  const files = e.dataTransfer?.files;
  if (files && files.length && !DRAG) {
    const dz = e.target.closest?.('[data-dropzone],[data-dropzone-task],.drawer');
    if (!dz) return;
    e.preventDefault();
    clearDropMarks();
    if (dz.dataset.dropzone) handleFiles(files, { project: dz.dataset.dropzone });
    else {
      const t = task(dz.dataset.dropzoneTask || S.ui.drawer);
      if (t) handleFiles(files, { project: t.project, task: t.id });
    }
    return;
  }
  if (!DRAG) return;
  e.preventDefault();
  const d = DRAG;
  const target = d.target?.contains(e.target) ? d.target : null;
  clearDropMarks();
  if (!target) return;
  if (d.type === 'card') {
    moveCard(d, target);
  } else if (d.type === 'row') {
    const t = task(d.id);
    if (!t) return;
    const { lkey, group, taskRow } = target.dataset;
    const v = viewOf(lkey);
    const dir = v.sort.f === 'manual' ? v.sort.dir : 1;
    const ids = new Set(
      $$('[data-task-row]', target.closest('.tlist'))
        .filter(row => row.dataset.group === group && row !== d.source)
        .map(row => row.dataset.taskRow),
    );
    const rows = D()
      .tasks.filter(x => ids.has(x.id))
      .sort((a, b) => (a.order - b.order) * dir);
    const i = rows.findIndex(x => x.id === taskRow) + (d.before ? 0 : 1);
    const patch = { order: between(rows[i - 1], rows[i], dir) };
    if (v.group === 'status' && ST[group]) patch.status = group;
    if (v.group === 'priority' && PR[group]) patch.priority = group;
    if (v.group === 'assignee') patch.assignee = group === 'none' ? null : group;
    if (v.group === 'project' && proj(group)) patch.project = group;
    if (v.group === 'due' && group !== d.source.dataset.group) {
      if (group === 'today') patch.due = dOff(0);
      else if (group === 'nodate') patch.due = null;
    }
    const switched = v.sort.f !== 'manual';
    mutate(() => {
      applyPatch(t, patch);
      if (switched) v.sort = { f: 'manual', dir: 1 };
    });
    if (switched) toast('Sorted manually to keep your order', { kind: 'info', ms: 2200 });
  } else if (d.type === 'cal') {
    const day = target.dataset.dropDay;
    const t = task(d.id);
    if (!t || !day || t.due === day) return;
    const len = t.start && t.due ? diffD(parse(t.due), parse(t.start)) : null;
    fxSet({ moved: t.id });
    updateTask(t.id, { due: day, ...(len != null ? { start: iso(addD(parse(day), -len)) } : {}) });
    toast(`Rescheduled “${t.title}” to ${fmtDate(day)}`, { ms: 2200 });
  }
});

/* timeline bar drag + table column resize (pointer events) */
document.addEventListener('pointerdown', e => {
  if (e.button !== 0) return;
  const rz = e.target.closest?.('[data-rsz]');
  if (rz) {
    e.preventDefault();
    e.stopPropagation();
    const c = rz.dataset.rsz,
      key = rz.dataset.key,
      v = viewOf(key);
    const tbl = rz.closest('table');
    const col = tbl?.querySelector(`col[data-col="${c}"]`);
    if (!col || !tbl) return;
    const w0 = col.getBoundingClientRect().width || parseFloat(col.style.width);
    const tw0 = tbl.getBoundingClientRect().width;
    const colWidth = col.style.width;
    const tableWidth = tbl.style.width;
    const x0 = e.clientX;
    rz.classList.add('on');
    const mv = ev => {
      if (ev.pointerId !== e.pointerId) return;
      const w = Math.max(64, w0 + ev.clientX - x0);
      col.style.width = w + 'px';
      tbl.style.width = tw0 + w - w0 + 'px';
    };
    const up = ev => {
      if (ev.pointerId !== e.pointerId) return;
      removeEventListener('pointermove', mv);
      removeEventListener('pointerup', up);
      removeEventListener('pointercancel', up);
      if (ev.type === 'pointercancel') {
        rz.classList.remove('on');
        col.style.width = colWidth;
        tbl.style.width = tableWidth;
        return;
      }
      v.colW[c] = Math.max(64, Math.round(w0 + ev.clientX - x0));
      save();
      S.ui.justResized = true;
      setTimeout(() => {
        S.ui.justResized = false;
      }, 60);
      render();
    };
    addEventListener('pointermove', mv);
    addEventListener('pointerup', up);
    addEventListener('pointercancel', up);
    return;
  }
  const b = e.target.closest?.('[data-bar]');
  if (!b) return;
  const x0 = e.clientX;
  const l0 = parseFloat(b.style.left);
  const dw = +b.dataset.dw;
  let moved = false;
  const mv = ev => {
    if (ev.pointerId !== e.pointerId) return;
    const dx = ev.clientX - x0;
    if (Math.abs(dx) > 4) {
      moved = true;
      b.classList.add('dragging');
    }
    if (moved) b.style.left = l0 + Math.round(dx / dw) * dw + 'px';
  };
  const up = ev => {
    if (ev.pointerId !== e.pointerId) return;
    removeEventListener('pointermove', mv);
    removeEventListener('pointerup', up);
    removeEventListener('pointercancel', up);
    if (!moved) return;
    if (ev.type === 'pointercancel') {
      b.classList.remove('dragging');
      b.style.left = l0 + 'px';
      return;
    }
    S.ui.suppressClick = true;
    setTimeout(() => {
      S.ui.suppressClick = false;
    }, 60);
    const days = Math.round((ev.clientX - x0) / dw);
    const t = task(b.dataset.bar);
    if (!days || !t) {
      render();
      return;
    }
    updateTask(t.id, {
      ...(t.due ? { due: iso(addD(parse(t.due), days)) } : {}),
      ...(t.start ? { start: iso(addD(parse(t.start), days)) } : {}),
    });
    toast(`Moved “${t.title}” ${Math.abs(days)} day${Math.abs(days) > 1 ? 's' : ''} ${days > 0 ? 'later' : 'earlier'}`, { ms: 2200 });
  };
  addEventListener('pointermove', mv);
  addEventListener('pointerup', up);
  addEventListener('pointercancel', up);
});
