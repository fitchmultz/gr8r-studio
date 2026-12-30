interface ImportMetaEnv {
  readonly VITE_SYNC_URL?: string;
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
