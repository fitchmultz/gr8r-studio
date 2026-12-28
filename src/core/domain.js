/* Pure DOM-free workspace domain rules shared by browser actions and server API. */
export {
  DomainError,
  DEFAULT_PREFS,
  RECUR_DAYS,
  DEFAULT_CLAIM_TTL_MS,
  MAX_SUMMARY_CHARS,
  createDefaultState,
  UNSAFE_OBJECT_IDS,
  isPlainObject,
} from './domain/base.js';
export { validateWorkspaceImport } from './domain/import.js';
export {
  findMember,
  findProject,
  findTask,
  canSeeProject,
  visibleProjectsOf,
  commentsOfTask,
  childrenOfTask,
  isTaskOverdue,
  openDepsOfTask,
  isTaskBlocked,
  isClaimActive,
  isTaskReady,
  projectProgress,
  ensureTeams,
  ensureLabels,
  resolveLabel,
  createLabel,
  updateLabel,
  deleteLabel,
  scrubViewFilters,
  resolveProject,
  requireProject,
  resolveTask,
  requireTask,
  resolveMember,
  removeMember,
  resolveSubtask,
} from './domain/lookups.js';
export { isDescendantTask, normalizeAgentName } from './domain/validation.js';
export {
  mentionsWorkspaceOwner,
  pushNotif,
  formatNotifForApi,
  queryInbox,
  setNotifRead,
  markAllNotifsRead,
  deleteNotif,
  projectLastAt,
  sortProjects,
  logActivity,
} from './domain/activity.js';
export { createProject, updateProject, deleteProject, duplicateProject } from './domain/projects.js';
export {
  fileTypeFromName,
  formatByteSize,
  buildAttachmentBlobUrl,
  attachFileRecord,
  formatFileForApi,
  queryFiles,
  deleteWorkspaceFile,
  docsOfProject,
  requireDoc,
  createDoc,
  updateDoc,
  upsertDoc,
  deleteDoc,
  formatDocForApi,
} from './domain/files.js';
export { isTaskPrUrl } from './domain/links.js';
export { createTask, duplicateTask, deleteTasks } from './domain/tasks.js';
export { applyTaskPatch } from './domain/edit-task.js';
export {
  claimTask,
  releaseTask,
  claimNextReadyTask,
  addSubtask,
  updateSubtask,
  removeSubtask,
  promoteSubtask,
  addComment,
  updateComment,
  deleteComment,
  toggleReaction,
} from './domain/actions.js';
export {
  indexById,
  taskFormatter,
  formatTaskForApi,
  formatProjectForApi,
  completedTime,
  sortTasksBy,
  queryTasks,
  searchMatcher,
  searchWorkspace,
} from './domain/query.js';
export { diffWorkspacePatch, isWorkspacePatchEmpty } from './domain/diff.js';
export { applyWorkspacePatch } from './domain/merge.js';
export { extractPullRequestTaskRefs, syncGitHubPullRequests } from './domain/github.js';
