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
  last?: number;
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
  mergedAt?: string | null;
  updatedAt?: string | null;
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
  estimate?: string | null;
  created?: number;
  updated?: number;
  completedAt?: number | null;
  order?: number;
  fav?: boolean;
  archived?: boolean;
  recur?: TaskRecur | string | null;
  claimedBy?: string | null;
  claimedAt?: number | null;
  claimExpiresAt?: number | null;
  claimStatus?: string | null;
  claimSessionId?: string | null;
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
  reactions?: Record<string, string[]>;
  [key: string]: unknown;
}

export interface WorkspaceDoc {
  id: string;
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

export interface WorkspaceUiState {
  fx: Record<string, unknown>;
  route: string;
  params: Record<string, unknown>;
  history: unknown[];
  collapsed: boolean;
  mnav: boolean;
  expanded: Record<string, boolean>;
  drawer: string | null;
  drawerFull: boolean;
  drawerTab: string;
  modals: Array<Record<string, unknown>>;
  pop: unknown;
  palette: Record<string, unknown> | null;
  loading: boolean;
  syncError: string;
  persistError?: string;
  retryingSync: boolean;
  sel: Set<string>;
  composer: unknown;
  editCell: unknown;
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
  errors: Record<string, string>;
  drafts: Record<string, string>;
  form?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface AppStoreState {
  data: WorkspaceData;
  prefs: WorkspacePrefs;
  views: Record<string, Record<string, unknown>>;
  ui: WorkspaceUiState;
}

export interface FeedDeltaPayload {
  upserts?: Record<string, Array<{ id: string; at?: number; [key: string]: unknown }>>;
  deletes?: Record<string, string[]>;
  positions?: Record<string, Array<[string, number]>>;
  counts?: Record<string, number>;
}

export interface WorkspaceDelta {
  upserts?: Record<string, Array<{ id: string; at?: number; [key: string]: unknown }>>;
  deletes?: Record<string, string[]>;
  positions?: Record<string, Array<[string, number]>>;
  metaChanged?: Record<string, unknown>;
  metaPatched?: Record<string, { set?: Record<string, unknown>; unset?: string[] }>;
  metaDeleted?: string[];
  liteFeeds?: FeedDeltaPayload;
}
