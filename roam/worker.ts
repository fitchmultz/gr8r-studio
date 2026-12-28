import { defineFacet } from '@earendil-works/pi-roam/v1';
import { defineDoc, defineExtension, defineTool, ProviderDoc, section } from '@earendil-works/pi-roam/v1/worker';
import { HarnessPlugins } from '@earendil-works/pi-roam/v1/worker/harness';
import { createGr8rDurableExtensionWithPrimitives } from '../extensions/durable/core.js';
import { contributeSkills } from './own.ts';

export default defineFacet((_host, self) => {
  contributeSkills(self);
  const primitives = { defineDoc, defineExtension, defineTool, ProviderDoc, section };
  self.contribute(HarnessPlugins, [createGr8rDurableExtensionWithPrimitives(primitives, { host: 'roam' })]);
});
