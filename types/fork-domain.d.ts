export interface WorkspaceStatus {
  readonly id: string;
  readonly name: string;
}

export interface WorkspacePriority {
  readonly id: string;
  readonly name: string;
  readonly w: number;
}

export interface WorkspaceLabel {
  id: string;
  name: string;
  c: string;
}

export interface WorkspaceTeam {
  id: string;
  name: string;
  icon: string;
  c: string;
  desc: string;
  members?: string[];
}

export interface WorkspaceMember {
  id: string;
  name: string;
  email?: string;
  role?: string;
  team?: string;
  title?: string;
  c?: string;
  status?: string;
  last?: number | null;
  tz?: string;
}

export interface WorkspaceInfo {
  id?: string;
  name: string;
  url?: string;
  c: string;
  plan?: string;
  brand?: boolean;
}

export interface Milestone {
  name: string;
  date: string;
}

export interface WorkspaceProject {
  id: string;
  key: string;
  name: string;
  icon?: string;
  color?: string;
  status?: string;
  team?: string;
  lead?: string | null;
  due?: string | null;
  start?: string | null;
  fav?: boolean;
  archived?: boolean;
  archivedAt?: number | null;
  seq?: number;
  private?: boolean;
  members?: string[];
  desc?: string;
  milestones?: Milestone[];
  last?: number;
  created?: number;
  updated?: number;
}

export interface Subtask {
  id: string;
  title: string;
  done: boolean;
  assignee?: string | null;
  due?: string | null;
  note?: string;
}

export interface TaskPrLink {
  repo: string;
  number: number;
  url: string;
  title?: string;
  state?: string;
  draft?: boolean;
  merged?: boolean;
  closing?: boolean;
  headRef?: string;
  mergedAt?: number;
  mergedAtExact?: boolean;
  updatedAt?: number;
  createdAt?: number;
  linkedSeq?: number;
  mergedSeq?: number;
  observedOpenAt?: number;
  source?: string;
}

export interface TaskAttachment {
  id?: string;
  name?: string;
  blobId?: string;
  url?: string;
  mime?: string;
  sizeBytes?: number;
  [key: string]: unknown;
}

export interface TaskRecur {
  freq: string;
  interval?: number;
  [key: string]: unknown;
}

export interface WorkspaceTask {
  id: string;
  key: string;
  project: string;
  title: string;
  status: string;
  assignee?: string | null;
  priority?: string | null;
  due?: string | null;
  start?: string | null;
  parent?: string | null;
  discoveredFrom?: string | null;
  labels: string[];
  subtasks: Subtask[];
  attachments: TaskAttachment[];
  deps: string[];
  prs?: TaskPrLink[];
  desc?: string;
  descMd?: string;
  receipt?: Record<string, unknown> | null;
  estimate?: string | null;
  created?: number;
  updated?: number;
  completedAt?: number | null;
  canceledAt?: number | null;
  archivedAt?: number | null;
  prevStatus?: string;
  order?: number;
  fav?: boolean;
  archived?: boolean;
  recur?: string | null;
  repeatOf?: string;
  claimedBy?: string | null;
  claimedAt?: number | null;
  claimExpiresAt?: number | null;
  claimStatus?: string | null;
  claimedSessionId?: string | null;
  lastAgent?: string;
  [key: string]: unknown;
}

export interface WorkspaceComment {
  id: string;
  task: string;
  by?: string | null;
  agent?: string | null;
  text: string;
  at?: number;
  updated?: number;
  needsOwner?: boolean;
  editedAt?: number;
  re?: Record<string, string[]>;
  [key: string]: unknown;
}

export interface WorkspaceDoc {
  id: string;
  by?: string;
  updatedBy?: string;
  agent?: string;
  project?: string | null;
  title: string;
  slug?: string;
  body?: string;
  pinned?: boolean;
  created?: number;
  updated?: number;
  [key: string]: unknown;
}

export interface WorkspaceFile {
  id: string;
  by?: string;
  agent?: string;
  project?: string | null;
  task?: string | null;
  name?: string;
  type?: string;
  size?: string;
  sizeBytes?: number;
  blobId?: string;
  mime?: string;
  url?: string;
  at?: number;
  [key: string]: unknown;
}

export interface WorkspaceNotif {
  id: string;
  snippet?: string;
  type?: string;
  by?: string | null;
  agent?: string | null;
  task?: string | null;
  project?: string | null;
  text?: string;
  read?: boolean;
  at?: number;
  [key: string]: unknown;
}

export interface WorkspaceActivity {
  id: string;
  verb?: string;
  by?: string | null;
  agent?: string | null;
  task?: string | null;
  project?: string | null;
  extra?: string;
  at?: number;
  [key: string]: unknown;
}

export interface WorkspaceEvent {
  id: string;
  project?: string | null;
  title?: string;
  date?: string;
  time?: string;
  [key: string]: unknown;
}

export interface ViewFilter {
  f: string;
  op: 'is' | 'not';
  v: string[];
}

export interface SavedView {
  id: string;
  name: string;
  project?: string | null;
  filters?: ViewFilter[];
  [key: string]: unknown;
}

export interface WorkspacePrefs {
  theme?: string;
  accent?: string;
  side?: string;
  density?: string;
  weekStart?: number;
  dateFmt?: string;
  lang?: string;
  tz?: string;
  motion?: string;
  home?: string;
  openTasks?: string;
  name?: string;
  title?: string;
  hidePersonal?: boolean;
  hiddenProjects?: string[];
  [key: string]: unknown;
}

export interface NotifPrefs {
  assign_status?: boolean;
  email_mention?: boolean;
  email_assign?: boolean;
  email_digest?: boolean;
  email_comment?: boolean;
  push_mention?: boolean;
  push_assign?: boolean;
  push_comment?: boolean;
  push_due?: boolean;
  mention_all?: boolean;
  assign_self?: boolean;
  mention_ws?: boolean;
  mention_team?: boolean;
  [key: string]: unknown;
}

export interface WorkspaceData {
  ws: WorkspaceInfo;
  workspaces: WorkspaceInfo[];
  me: string;
  members: WorkspaceMember[];
  teams: WorkspaceTeam[];
  labels: WorkspaceLabel[];
  projects: WorkspaceProject[];
  tasks: WorkspaceTask[];
  comments: WorkspaceComment[];
  activity: WorkspaceActivity[];
  notifs: WorkspaceNotif[];
  files: WorkspaceFile[];
  docs: WorkspaceDoc[];
  events: WorkspaceEvent[];
  projOrder: string[];
  savedViews: SavedView[];
  recentSearches: string[];
  notifPrefs: NotifPrefs;
  activityTotal?: number;
  notifTotal?: number;
  unreadInboxCount?: number;
  prWatermarks?: Record<string, number>;
  [key: string]: unknown;
}

export interface WorkspaceState {
  data: WorkspaceData;
  prefs: WorkspacePrefs;
  views: Record<string, Record<string, unknown>>;
  collapsed: boolean;
  [key: string]: unknown;
}

export type TaskRef = string | WorkspaceTask;
export type ProjectRef = string | WorkspaceProject;
export type DocRef = string | Pick<WorkspaceDoc, 'id'>;
export type SubtaskInput = string | Partial<Subtask>;

export interface MutationOptions {
  now?: number | undefined;
  by?: string;
  agent?: string | null | undefined;
  sessionId?: string | null | undefined;
  projectId?: string | null | undefined;
  source?: string | undefined;
  tz?: string | undefined;
  fmtDate?: (date: string) => string;
  needsOwner?: boolean;
  skipNotif?: boolean;
  skipNotifs?: boolean;
  skipStatusNotif?: boolean;
  skipAssignNotif?: boolean;
  skipNeedsOwnerNotif?: boolean;
  allowUntitled?: boolean;
  comment?: string;
  snippet?: string;
  project?: ProjectRef;
  starterTasks?: string[];
  name?: string;
  status?: string;
  title?: string;
  assignee?: string | null;
  deps?: TaskRef[];
  parent?: TaskRef | null;
  force?: boolean;
  ttlMs?: number | null;
}

export interface TaskInput {
  project?: ProjectRef;
  title?: string;
  id?: string | undefined;
  key?: string | undefined;
  status?: string;
  priority?: string | null | undefined;
  assignee?: string | null;
  parent?: TaskRef | null;
  discoveredFrom?: TaskRef | { id: string } | null | undefined;
  due?: string | null;
  start?: string | null;
  labels?: string[];
  addLabels?: string[];
  removeLabels?: string[];
  deps?: TaskRef[];
  addDeps?: TaskRef[];
  removeDeps?: (TaskRef | null | undefined)[];
  subtasks?: SubtaskInput[];
  attachments?: TaskAttachment[];
  prs?: unknown[];
  desc?: string;
  descMd?: string;
  descHtml?: string;
  descMarkdown?: string;
  description?: string;
  appendDesc?: string;
  estimate?: string | number | null;
  comment?: string;
  receipt?: unknown;
  commit?: string;
  pr?: unknown;
  verified?: unknown;
  sessionId?: string;
  created?: number;
  updated?: number;
  order?: number | undefined;
  fav?: boolean;
  recur?: string | null;
  completedAt?: number | null;
  canceledAt?: number | null;
  claimedBy?: string | null;
  claimedAt?: number | null;
  claimExpiresAt?: number | null;
  claimedSessionId?: string | null;
  archived?: boolean | 0 | 1;
}

export interface DocInput {
  id?: string;
  doc?: DocRef | null;
  project?: ProjectRef;
  title?: string;
  slug?: string | undefined;
  pinned?: boolean | undefined;
  body?: string;
  bodyMarkdown?: string | undefined;
  bodyHtml?: string;
  appendBody?: string;
}

export type ProjectInput = { [K in keyof WorkspaceProject]?: WorkspaceProject[K] | undefined } & {
  addMilestones?: Milestone[];
  removeMilestones?: string[];
};

export interface FileInput {
  name?: string;
  task?: TaskRef;
  project?: ProjectRef;
  target?: string;
  blobId?: string | null;
  size?: string;
  sizeBytes?: number;
  mime?: string;
  url?: string;
  id?: string;
  type?: string;
}

export interface QueryFilters {
  project?: ProjectRef | undefined;
  task?: TaskRef;
  type?: string;
  unread?: boolean | string;
  status?: string;
  priority?: string;
  assignee?: string;
  label?: string;
  parent?: string;
  claimed?: boolean | string;
  archived?: boolean | string;
  ready?: boolean | string;
  due?: string;
  q?: string;
  sort?: string;
  dir?: number | string;
  limit?: number | string | null | undefined;
}

export interface FieldPatch {
  set?: Record<string, unknown>;
  deleted?: string[];
}

export interface ListPatch<Row, Update = FieldPatch> {
  created?: Row[];
  deleted?: string[];
  updated?: Record<string, Update>;
  order?: string[];
}

export interface TaskPatch {
  fields?: FieldPatch;
  subtasks?: ListPatch<Subtask>;
  base?: Partial<Pick<WorkspaceTask, 'labels' | 'deps'>>;
  attachments?: ListPatch<TaskAttachment>;
}

export interface CommentPatch {
  fields?: FieldPatch;
  re?: FieldPatch;
}

export interface WorkspacePatch {
  projects?: ListPatch<WorkspaceProject>;
  members?: ListPatch<WorkspaceMember>;
  tasks?: ListPatch<WorkspaceTask, TaskPatch>;
  comments?: ListPatch<WorkspaceComment, CommentPatch>;
  teams?: ListPatch<WorkspaceTeam>;
  labels?: ListPatch<WorkspaceLabel>;
  workspaces?: ListPatch<WorkspaceInfo>;
  files?: ListPatch<WorkspaceFile>;
  docs?: ListPatch<WorkspaceDoc>;
  notifs?: ListPatch<WorkspaceNotif>;
  events?: ListPatch<WorkspaceEvent>;
  savedViews?: ListPatch<SavedView>;
  activityCleared?: boolean;
  activityAdded?: WorkspaceActivity[];
  projOrder?: string[];
  ws?: FieldPatch;
  notifPrefs?: FieldPatch;
  me?: string;
  recentSearches?: string[];
  extraData?: Record<string, unknown>;
  prefs?: FieldPatch;
  views?: FieldPatch;
  collapsed?: boolean;
}

export type SpecDraft = { id: string; value: string; base: string };

export type UploadTarget = { project?: string | undefined; task?: string | undefined };

export type PendingUpload = UploadTarget & { id: string; name: string; size: string };

export type FormFile = { name: string; size: string; type: string; raw: File };

export type TaskForm = TaskInput & {
  title: string;
  desc: string;
  baseDesc?: string;
  project: string;
  status: string;
  assignee: string | null;
  priority: string | null;
  parent: string | null;
  due: string | null;
  start: string | null;
  recur: string | null;
  labels: string[];
  subtaskDraft: string;
  files: FormFile[];
  subtasks: Subtask[];
  more: boolean;
};

export type ProjectForm = ProjectInput & { name: string; desc: string; tmpl: string };

export type RouteParams = { id?: string; tab?: string; sec?: string; doc?: string; file?: string };

export type ActionPopover = {
  id?: string | undefined;
  type: string;
  i?: number | undefined;
  ctx?: string | undefined;
  key?: string | undefined;
  vid?: string | undefined;
  field?: string | undefined;
  top?: number;
  x?: number;
  y?: number;
  w?: number;
  q?: string;
  m?: string;
  edit?: number | null;
};

export type ActionModal = {
  type: string;
  id?: string;
  file?: WorkspaceFile;
  body?: string;
  edit?: string;
  layout?: string;
  key?: string;
  pid?: string;
  typeName?: string;
  busy?: boolean;
  error?: string;
  value?: string;
  onCancel?: () => void;
  run?: (value: string) => unknown;
};

export type ActionPalette = {
  q: string;
  mode: string;
  scope: string;
  hl: number;
  composing?: boolean;
  _flat?: Array<{ keepPalette?: boolean; run: () => void }>;
};

export interface WorkspaceUiState {
  fx: Record<string, unknown>;
  route: string;
  collapsed: boolean;
  mnav: boolean;
  expanded: Record<string, boolean>;
  drawer: string | null;
  drawerFull: boolean;
  drawerTab: string;
  loading: boolean;
  syncError: string;
  persistError?: string;
  retryingSync: boolean;
  sel: Set<string>;
  openTasks: Record<string, boolean>;
  collapsedGroups: Record<string, boolean>;
  calDate: string | null;
  calMode: string;
  tlZoom: string;
  tlGroup: string;
  fileView: string;
  projView: string;
  homeTab: string;
  inboxCat: string;
  inboxUnread: boolean;
  inboxSel: string | null;
  notifFilter: string;
  settings: string;
  searchQ: string;
  searchCat: string;
  myView: string;
  membersTab: string;
  collapsedCols: Record<string, boolean>;
  drafts: Record<string, string>;
  [key: string]: unknown;
  params: RouteParams;
  history: Array<{ route: string; params: RouteParams }>;
  modals: ActionModal[];
  pop: ActionPopover | null;
  palette: ActionPalette | null;
  composer: { ctx: string; group?: string | undefined; gb: TaskInput } | null;
  editCell: { id: string; f: 'title' | 'estimate'; opener: string | null } | null;
  errors: Record<string, string | null> & { title?: string | null; pname?: string | null; pname2?: string | null };
  form?: TaskForm;
  pform?: ProjectForm;
  specEdit?: SpecDraft | null;
  uploads?: PendingUpload[];
  confirmText?: string;
  docSel?: Record<string, string>;
  docEdit?: Record<string, boolean>;
  mention?: { tid: string; inputId: string; q: string; end: number } | null;
  subOpen?: { sid: string } | null;
  justResized?: boolean;
  modalBgDown?: Element | null;
  drawerOpener?: string | null;
  popOpener?: string | null;
  palOpener?: string | null;
  newLabelName?: string;
  newLabelColor?: string | null;
  threadOrder?: string;
  fileQ?: string;
  fileType?: string;
  fileSort?: string;
  memQ?: string;
  projQ?: string;
  projSort?: string;
  projStatus?: string;
  projectWork?: string;
  actAgent?: string;
  actFilter?: string;
  actProject?: string;
  shipAgent?: string;
  shipProject?: string;
  shipQ?: string;
  showNeeds?: string;
  allReady?: string;
  archTab?: string;
}

export interface AppStoreState {
  data: WorkspaceData;
  prefs: WorkspacePrefs;
  views: Record<string, Record<string, unknown>>;
  ui: WorkspaceUiState;
}

export interface FeedDeltaPayload {
  upserts?: Record<string, Array<{ id: string; at?: number | null; [key: string]: unknown }>>;
  deletes?: Record<string, string[]>;
  positions?: Record<string, Array<[string, number]>>;
  counts?: Record<string, number>;
}

export interface WorkspaceDelta {
  upserts?: Record<string, Array<{ id: string; at?: number | null; [key: string]: unknown }>>;
  deletes?: Record<string, string[]>;
  positions?: Record<string, Array<[string, number]>>;
  metaChanged?: Record<string, unknown>;
  metaPatched?: Record<string, { set?: Record<string, unknown>; unset?: string[] }>;
  metaDeleted?: string[];
  liteFeeds?: FeedDeltaPayload;
}
