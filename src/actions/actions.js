import { A as actions, dispatchTable } from './actions-dispatch.js';
import { formsActions, formsInputs, formsKeys } from './actions-forms.js';
import { labelsActions, labelsInputs } from './actions-labels.js';
import { notificationsActions } from './actions-notifications.js';
import { popoversActions, popoversInputs } from './actions-popovers.js';
import { projectsActions, projectsBlurs, projectsInputs } from './actions-projects.js';
import { specUploadActions, specUploadInputs, specUploadKeys } from './actions-spec-upload.js';
import { tasksActions, tasksBlurs, tasksDoubleClicks, tasksInputs, tasksKeys } from './actions-tasks.js';
import { uiActions, uiInputs, uiKeys } from './actions-ui.js';
import { viewsActions, viewsInputs } from './actions-views.js';
import { workspaceActions, workspaceInputs } from './actions-workspace.js';

export const A = Object.assign(actions, {
  ...uiActions,
  ...formsActions,
  ...labelsActions,
  ...notificationsActions,
  ...popoversActions,
  ...projectsActions,
  ...specUploadActions,
  ...tasksActions,
  ...viewsActions,
  ...workspaceActions,
});
/** @type {{ importWorkspace?: (el: unknown) => Promise<void> }} */
const additionalInputs = {};
export const IN = dispatchTable(
  Object.assign(additionalInputs, {
    ...uiInputs,
    ...formsInputs,
    ...labelsInputs,
    ...popoversInputs,
    ...projectsInputs,
    ...specUploadInputs,
    ...tasksInputs,
    ...viewsInputs,
    ...workspaceInputs,
  }),
);
export const KEY = dispatchTable({ ...uiKeys, ...formsKeys, ...specUploadKeys, ...tasksKeys });
export const DBL = dispatchTable({ ...tasksDoubleClicks });
export const BLUR = dispatchTable({ ...projectsBlurs, ...tasksBlurs });

export { RECUR_DAYS } from '../core/domain/base.js';
export { createProject } from './actions-projects.js';
export { clearSpecEdit, discardSpec, handleFiles, startSpecEdit } from './actions-spec-upload.js';
export { ctxTo } from './actions-popovers.js';
export { applyPatch, createTask, deleteTasks, updateTask } from './actions-tasks.js';
export { confirmDlg, copy, curProjectId, loadingBtn, projectFromKey } from './actions-utils.js';
export { colTasks } from './actions-views.js';
