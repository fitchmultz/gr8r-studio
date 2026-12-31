import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const EMPTY_GR8R_ENV = { GR8R_URL: '', GR8R_TOKEN: '', GR8R_CONFIG: '', XDG_CONFIG_HOME: '' };

// Stage a Git-style install: Roam's own API packages must not resolve inside the plugin tree.
export async function stageRoamPlugin() {
  const root = join(import.meta.dirname, '../..');
  const directory = await mkdtemp(join(tmpdir(), 'gr8r-roam-'));
  const close = () => rm(directory, { recursive: true, force: true });
  try {
    for (const path of ['package.json', 'roam', 'skills', 'extensions', 'cli', 'src']) {
      await cp(join(root, path), join(directory, path), { recursive: true });
    }
    return { directory, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function server() {
  const { directory, close } = await stageRoamPlugin();
  return {
    options: { plugins: [directory] },
    env: EMPTY_GR8R_ENV,
    close,
  };
}
