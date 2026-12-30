import { hasText } from '../core/domain/base.js';
import { captureLocalViewFilters, containsViewFilter, ui } from './actions-state.js';
import { D, S, captureUndo, labelOf, save } from '../core/store.js';
import { createLabel as domainCreateLabel, deleteLabel as domainDeleteLabel, updateLabel as domainUpdateLabel } from '../core/domain/lookups.js';
import { mutate, toast } from '../ui/toast.js';
import { render } from '../shell/render.js';
import { openModal } from '../overlays/modals.js';
import { confirmDlg, errorMessage, input, isId, renderUndo } from './actions-utils.js';
/** @import { ActionTarget } from './actions-state.js' */

/** @param {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} el */
const newLabelName = el => {
  ui.newLabelName = el.value;
};
/** @param {ActionTarget} el */
const setNewLabelColor = el => {
  ui.newLabelColor = el.dataset['v'] ?? null;
  render();
};
const createLabelSetting = () => {
  const editor = input('#set-lbl-name');
  const name = (editor?.value ?? ui.newLabelName ?? '').trim();
  if (name === '') {
    return;
  }
  try {
    const color = ui.newLabelColor;
    const created = domainCreateLabel(D(), { name, ...(hasText(color) ? { color } : {}) });
    ui.newLabelColor = null;
    ui.newLabelName = '';
    if (editor) {
      editor.value = '';
    }
    save();
    render();
    toast(`Created label “${created.name}”`);
  } catch (err) {
    toast(errorMessage(err, 'Could not create label'), { kind: 'err' });
  }
};
/** @param {ActionTarget} el */
const recolorLabelSetting = el => {
  const id = el.dataset['id'];
  const cur = hasText(id) ? labelOf(id) : null;
  if (!cur) {
    return;
  }
  const color = el.dataset['v'];
  if (!hasText(color)) {
    return;
  }
  try {
    mutate(() => domainUpdateLabel(D(), cur.id, { color }));
  } catch (err) {
    toast(errorMessage(err, 'Could not recolor label'), { kind: 'err' });
  }
};
/** @param {ActionTarget} el */
const renameLabelSetting = el => {
  const id = el.dataset['id'];
  const cur = hasText(id) ? labelOf(id) : null;
  if (!cur) {
    return;
  }
  openModal({
    type: 'prompt',
    title: 'Rename label',
    label: 'Label name',
    value: cur.name,
    ok: 'Save',
    run: /** @param {string} val */ val => {
      const next = val.trim();
      if (next === '') {
        return 'Enter a label name';
      }
      if (next === cur.name) {
        return true;
      }
      mutate(() => domainUpdateLabel(D(), cur.id, { name: next }));
      toast(`Renamed label to “${next}”`);
      return true;
    },
  });
};
/** @param {ActionTarget} el */
const deleteLabelSetting = el => {
  const id = el.dataset['id'];
  const cur = hasText(id) ? labelOf(id) : null;
  if (!cur) {
    return;
  }
  const used = D().tasks.filter(t => !(t.archived ?? false) && t.labels.includes(cur.id)).length;
  confirmDlg({
    title: `Delete label “${cur.name}”?`,
    body: used !== 0 ? `This label will be removed from <b>${used} task${used === 1 ? '' : 's'}</b>.` : 'This label is not currently used on any active tasks.',
    ok: 'Delete label',
    danger: true,
    run: () => {
      const finish = captureUndo({
        labels: isId(cur.id),
        tasks: t => t.labels.includes(cur.id) && ['labels'],
        savedViews: v => containsViewFilter(v.filters, 'labels', cur.id) && ['filters'],
      });
      const finishFilters = captureLocalViewFilters('labels', cur.id);
      if (mutate(() => domainDeleteLabel(D(), cur.id, { views: S.views }))) {
        const undo = renderUndo(finish());
        const undoFilters = finishFilters();
        toast(`Deleted label “${cur.name}”`, {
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

export const labelsInputs = { newLabelName };

export const labelsActions = { setNewLabelColor, createLabelSetting, recolorLabelSetting, renameLabelSetting, deleteLabelSetting };
