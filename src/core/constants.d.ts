import type { WorkspaceLabel, WorkspacePriority, WorkspaceStatus, WorkspaceTeam } from '../../types/fork-domain.js';

export declare const STATUSES: ReadonlyArray<WorkspaceStatus>;
export declare const ST: Record<string, WorkspaceStatus>;
export declare function isClosedStatus(s: unknown): boolean;
export declare const PRIOS: ReadonlyArray<WorkspacePriority>;
export declare const PR: Record<string, WorkspacePriority>;
export declare const LABELS: ReadonlyArray<WorkspaceLabel>;
export declare const LB: Record<string, WorkspaceLabel>;
export declare const PSTAT: Record<string, { readonly name: string; readonly c: string }>;
export declare const PCOLORS: Record<string, string>;
export declare const PICONS: ReadonlyArray<string>;
export declare const VIEW_FILTER_FIELD_KEYS: ReadonlyArray<string>;
export declare const VIEW_SORT_OPTIONS: ReadonlyArray<readonly [string, string, boolean]>;
export declare const VIEW_SORT_LABELS: Record<string, string>;
export declare const VIEW_GROUP_OPTIONS: ReadonlyArray<readonly [string, string, string] | readonly [string, string, string, string]>;
export declare const VIEW_GROUP_LABELS: Record<string, string>;
export declare const VIEW_MODES: ReadonlyArray<string>;
export declare const TEAMS_SEED: ReadonlyArray<WorkspaceTeam>;
