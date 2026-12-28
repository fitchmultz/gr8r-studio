import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pluginFile } from '@earendil-works/chord/plugins';
import type { FacetSelf, Registry } from '@earendil-works/pi-roam/v1';
import * as promptApi from '@earendil-works/pi-roam/v1/prompt';

type SkillsRegistry = Registry<readonly { id: string; text: string }[], unknown>;

function isSkillsRegistry(value: unknown): value is SkillsRegistry {
  return typeof value === 'object' && value !== null && Reflect.get(value, 'kind') === 'registry';
}

export function contributeSkills(self: FacetSelf): void {
  const registry: unknown = Reflect.get(promptApi, 'PluginSkills');
  if (!isSkillsRegistry(registry)) {
    return;
  }

  const id = 'gr8r-studio';
  const path = join(dirname(pluginFile('plugin.json')), '..', 'skills', id, 'SKILL.md');
  if (realpathSync(path) === path) {
    self.contribute(registry, [{ id, text: readFileSync(path, 'utf8') }]);
  }
}
