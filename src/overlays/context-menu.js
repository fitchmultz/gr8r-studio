/* ---------------- CONTEXT MENUS ---------------- */
import { ic } from '../core/icons.js';
import { ST, isClosedStatus } from '../core/constants.js';
import { S, proj, task, visibleProjects } from '../core/store.js';
import { activeHiddenMissionProjectIds } from '../features/mission-control.js';
import { manualColumn } from '../views/board.js';

export function ctxMenu(p) {
  const I = (act, icon, label, extra = '', r = '') =>
    `<button class="mi ${extra}" role="menuitem" data-a="${act}" data-id="${p.id}" data-key="${p.key || ''}">${ic(icon, 15)}${label}${r ? `<span class="r">${r}</span>` : ''}</button>`;
  const sep = '<div class="msep"></div>';
  if (p.ctx === 'task') {
    const t = task(p.id);
    if (!t) return '';
    return (
      I('openTask', 'panel-right-open', 'Open') +
      I('editTask', 'pencil', 'Edit task') +
      I('toggleDone', isClosedStatus(t.status) ? 'rotate-ccw' : 'circle-check', isClosedStatus(t.status) ? 'Reopen' : 'Mark complete') +
      (t.status !== 'canceled' ? I('cancelTask', 'circle-slash', 'Cancel task') : '') +
      sep +
      I('ctxStatus', 'circle-dot', 'Status…') +
      I('ctxAssign', 'user', 'Assign to…') +
      I('ctxPrio', 'signal-high', 'Priority…') +
      I('ctxMove', 'folder-input', 'Move to project…') +
      sep +
      I('toggleFavTask', 'star', t.fav ? 'Remove from favorites' : 'Add to favorites') +
      I('copyLink', 'link', 'Copy link') +
      I('dupTask', 'copy', 'Duplicate') +
      I('archiveTask', 'archive', 'Archive') +
      sep +
      I('delTask', 'trash-2', 'Delete', 'danger', 'Del')
    );
  }
  if (p.ctx === 'project') {
    const pr = proj(p.id);
    if (!pr) return '';
    const hiddenOnMc = activeHiddenMissionProjectIds(visibleProjects(), S.prefs).has(pr.id);
    return (
      I('openProject', 'arrow-up-right', 'Open') +
      I('toggleFavProj', 'star', pr.fav ? 'Remove from favorites' : 'Add to favorites') +
      I('toggleHideProj', hiddenOnMc ? 'eye' : 'eye-off', hiddenOnMc ? 'Show on Mission Control' : 'Hide on Mission Control') +
      I('editProject', 'pencil', 'Rename & edit') +
      I('copyLink', 'link', 'Copy link') +
      I('dupProject', 'copy', 'Duplicate') +
      sep +
      I('archiveProject', 'archive', pr.status === 'complete' ? 'Archive' : 'Archive project') +
      I('delProject', 'trash-2', 'Delete project', 'danger')
    );
  }
  if (p.ctx === 'column') {
    return (
      `<div class="mh">${ST[p.id].name}</div>` +
      I('colAdd', 'plus', 'Add task') +
      I('colCollapse', 'fold-horizontal', 'Collapse column') +
      (p.id === 'done'
        ? I('colArchive', 'archive', 'Archive completed')
        : p.id === 'canceled'
          ? I('colArchive', 'archive', 'Archive canceled')
          : I('colDoneAll', 'check-check', 'Mark all as done')) +
      (manualColumn(p.key, p.id) ? I('colSortPrio', 'arrow-down-wide-narrow', 'Sort by priority') : '')
    );
  }
  if (p.ctx === 'file') {
    return (
      I('previewFile', 'eye', 'Preview') +
      I('renameFile', 'pencil', 'Rename') +
      I('copyLink', 'link', 'Copy link') +
      I('dupFile', 'copy', 'Duplicate') +
      sep +
      I('delFile', 'trash-2', 'Delete', 'danger')
    );
  }
  if (p.ctx === 'savedview') {
    return `<button class="mi" role="menuitem" data-a="renameView" data-id="${p.vid}">${ic('pencil', 15)}Rename view</button><button class="mi danger" role="menuitem" data-a="delView" data-id="${p.vid}">${ic('trash-2', 15)}Delete view</button>`;
  }
  return '';
}
