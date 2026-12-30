export interface ViteImportMetaEnv {
  readonly DEV?: boolean;
  readonly VITE_SYNC_URL?: string;
}

declare global {
  interface ImportMeta {
    readonly env?: ViteImportMetaEnv;
  }

  interface Window {
    __gr8r?: {
      S: unknown;
      D: unknown;
      A: unknown;
      go: unknown;
      render: (preserveDirty?: boolean) => void;
      stopSync: () => void;
    };
  }
}
