import type { WorkspaceTask } from '../../types/fork-domain.js';

export interface TaskGroup {
  key: string;
  name: string;
  html: string;
  tasks: WorkspaceTask[];
  noAdd?: boolean;
  set?: Record<string, unknown>;
}

export declare function viewOf(key: string): Record<string, unknown>;
export declare function groupTasks(ts: readonly WorkspaceTask[], g: string): TaskGroup[];
