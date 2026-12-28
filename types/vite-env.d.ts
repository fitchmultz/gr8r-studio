export interface ViteImportMetaEnv {
  readonly VITE_SYNC_URL?: string;
}

declare global {
  interface ImportMeta {
    readonly env?: ViteImportMetaEnv;
  }
}
