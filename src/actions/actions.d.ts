import type { WorkspaceProject, WorkspaceTask } from '../../types/fork-domain.js';

export declare const A: Record<string, (el?: unknown, ev?: unknown) => unknown>;
export declare const IN: Record<string, (el?: unknown, ev?: unknown) => unknown>;
export declare const RECUR_DAYS: Record<string, number>;
export declare function createTask(f: Record<string, unknown>): WorkspaceTask;
export declare function applyPatch(t: WorkspaceTask, patch: Record<string, unknown>): string[];
export declare function updateTask(id: string, patch: Record<string, unknown>, opt?: { render?: boolean }): boolean | undefined;
export declare function confirmDlg(o: Record<string, unknown>): void;
export declare function copy(text: string, msg?: string): Promise<void>;
export declare function loadingBtn(id: string, ms: number, fn: () => unknown): void;
export declare function curProjectId(): string | null;
export declare function projectFromKey(key: string): WorkspaceProject | null;
export declare function ctxTo(type: string): () => void;
export declare function deleteTasks(ids: ReadonlyArray<string>): void;
export declare function handleFiles(files: ArrayLike<File>, ctx?: Record<string, unknown>): void;
export declare function colTasks(key: string, st: string): WorkspaceTask[];
export declare function createProject(f: Record<string, unknown>, tmplId?: string): WorkspaceProject;
