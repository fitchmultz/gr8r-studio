import type { ProjectInput, Subtask, TaskInput, WorkspaceData, WorkspaceFile, WorkspacePrefs } from './fork-domain.js';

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
