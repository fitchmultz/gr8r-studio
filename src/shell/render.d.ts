import type { WorkspaceData } from '../../types/fork-domain.js';

export declare function buildRouteHash(route: string, params?: Record<string, unknown>, drawerRef?: string | null, data?: WorkspaceData): string;
export declare function syncHashToState(replace?: boolean): void;
export declare function dismissDrawerInHistory(): void;
export declare function applyHashRoute(opt?: Record<string, unknown>): {
  unresolved?: boolean;
  route?: string;
  params?: Record<string, unknown>;
  [key: string]: unknown;
};
export declare function go(route: string, params?: Record<string, unknown>, opt?: Record<string, unknown>): void;
export declare function reduceMotion(): boolean;
export declare function fxSet(o: Record<string, unknown>): void;
export declare function fxc(kind: string, id: string): string;
export declare const FKEYS: ReadonlyArray<string>;
export declare function focusKey(el: Element | null): string | null;
export declare function tryFocus(key: string): boolean;
export declare function pageTitle(): string;
export declare function makeFocusable(root?: ParentNode): void;
export declare function render(): void;
export declare function renderSync(): void;
export declare function afterRender(): void;
export declare function countUp(): void;
export declare function autosize(el: HTMLTextAreaElement): void;
