import type {
  AppStoreState,
  WorkspaceComment,
  WorkspaceDelta,
  WorkspaceLabel,
  WorkspaceMember,
  WorkspacePrefs,
  WorkspaceProject,
  WorkspaceState,
  WorkspaceTask,
  WorkspaceTeam,
} from '../../types/fork-domain.js';

// oxlint-disable-next-line import/no-mutable-exports -- QX-001: matches upstream src/core/store.js live `export let TODAY` binding.
export declare let TODAY: Date;
export declare function refreshToday(): void;
export declare function calendarDate(): Date;
export declare const DEFAULT_PREFS: WorkspacePrefs;
export declare function getRev(): number;
export declare function getPendingSave(): (WorkspaceState & { rev?: number }) | null;
export declare function getSyncedBase(): WorkspaceState | null;
export declare function getEditBase(): WorkspaceState | null;
export declare const S: AppStoreState;
export declare function loadCache(): Promise<void>;
export declare function saveViewState(): void;
export declare function hydrate(b: Partial<WorkspaceState> | null | undefined): void;
export declare function setColdWorkspace(): void;
export declare function blobNow(r: number): WorkspaceState & { rev: number };
export declare function stampRev(r: number, blob?: WorkspaceState | null): void;
export declare function adoptSyncedState(r: number, state: Partial<WorkspaceState> | null | undefined): void;
export declare function clearSyncedBase(): void;
export declare function applyDeltas(state: WorkspaceState, deltas: unknown): WorkspaceState | null;
export declare function adoptDeltas(r: number, deltas: ReadonlyArray<WorkspaceDelta>): boolean;
export declare function appendFeedPage(
  kind: 'activity' | 'notifs',
  rows: ReadonlyArray<Record<string, unknown>>,
  counts?: Record<string, unknown>,
  pageRev?: number,
): boolean;
export declare function rebasePendingSave(newRev: number, serverState: WorkspaceState, ackedBlob: WorkspaceState): void;
export declare function setOnSave(fn: (() => void) | null): (() => void) | null;
export declare function setOnPersistError(fn: ((message: string) => void) | null): ((message: string) => void) | null;
export declare function save(): void;
export declare function captureUndo(
  select: Record<string, (row: Record<string, unknown>) => boolean | ReadonlyArray<string>>,
  trackCreations?: ReadonlyArray<string>,
): () => () => void;
export declare function captureTaskRemoval(ids: ReadonlyArray<string>, project?: string): () => () => void;
export declare function D(): AppStoreState['data'];
export declare function unreadNotifCount(): number;
export declare function remainingFeedCount(kind: 'activity' | 'notifs'): number;
export declare function hasMoreFeed(kind: 'activity' | 'notifs'): boolean;
export declare function adjustUnreadCount(delta: number): void;
export declare function me(): WorkspaceMember | undefined;
export declare function mem(id: string | null | undefined): WorkspaceMember | undefined;
export declare function proj(id: string | null | undefined): WorkspaceProject | undefined;
export declare function task(id: string | null | undefined): WorkspaceTask | undefined;
export declare function pColor(p: WorkspaceProject | null | undefined): string;
export declare function visibleProjects(): WorkspaceProject[];
export declare function canSee(p: WorkspaceProject): boolean;
export declare function tasksOf(pid: string): WorkspaceTask[];
export declare function allTasks(): WorkspaceTask[];
export declare function isOver(t: WorkspaceTask): boolean;
export declare function commentsOf(tid: string): WorkspaceComment[];
export declare function childrenOf(tid: string): WorkspaceTask[];
export declare function progressOf(pid: string): number;
export declare function taskProg(t: WorkspaceTask): number;
export declare function logAct(verb: string, t: WorkspaceTask | null, extra?: string): void;
export declare function team(id: string): WorkspaceTeam | null;
export declare function labelsList(): WorkspaceLabel[];
export declare function labelOf(id: string): WorkspaceLabel | null;
