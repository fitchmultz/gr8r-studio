import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { caseServer } from '@earendil-works/pi-roam/v1/testing';

export async function setGr8rFallbackUrl(url: string): Promise<void> {
  const config = join(caseServer().home, '.config', 'gr8r');
  await mkdir(config, { recursive: true });
  await writeFile(join(config, 'config.json'), JSON.stringify({ url }), { mode: 0o600 });
}
