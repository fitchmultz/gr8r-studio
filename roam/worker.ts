import {
  BACKGROUND_CONTEXT,
  contribute,
  defineFacet,
  forbidden,
  until,
  withAbortSignal,
  withTicks,
  type SessionId,
  type ThingId,
} from '@earendil-works/pi-roam/v1';
import { chord, defineDoc, defineExtension, defineTool, ProviderDoc, section, WorkerRuntime, type Extension } from '@earendil-works/pi-roam/v1/worker';
import { againWhen, HarnessPlugins, SessionHarness, thingHarness } from '@earendil-works/pi-roam/v1/worker/harness';
import { createGr8rDurableExtensionWithPrimitives, GR8R_DURABLE_EXTENSION_NAME } from '../extensions/durable/core.js';
import { FetchGr8rClient } from '../extensions/durable/http-client.js';
import { contributeSkills } from './own.ts';
import { gr8rPlugin } from './plugin.ts';
import { Gr8rProxy, Gr8rSettingsKind } from './settings.ts';

export function vaultedClient(session: SessionId, thing: ThingId): typeof FetchGr8rClient.create {
  return async (options, env, context = BACKGROUND_CONTEXT) => {
    const params = { session, thing };
    const { apiBase, url } = await chord(async ctx => (await ctx.get(Gr8rProxy, params)).endpoint({}, ctx), context);
    if (apiBase === null) {
      return FetchGr8rClient.create({ ...options, url: url ?? undefined }, env, context);
    }
    return FetchGr8rClient.create(
      {
        ...options,
        url: apiBase,
        authorizedRequest: ({ method, path, headers, body, signal }) =>
          chord(
            async ctx =>
              (await ctx.get(Gr8rProxy, params)).request(
                {
                  apiBase,
                  method,
                  path,
                  ...(headers['x-gr8r-agent'] === undefined ? {} : { agent: headers['x-gr8r-agent'] }),
                  ...(headers['idempotency-key'] === undefined ? {} : { idempotencyKey: headers['idempotency-key'] }),
                  ...(body === undefined ? {} : { body }),
                },
                ctx,
              ),
            withAbortSignal(signal, context),
          ),
      },
      env,
      context,
    );
  };
}

export default defineFacet((host, facet) => {
  contributeSkills(facet);
  const primitives = { defineDoc, defineExtension, defineTool, ProviderDoc, section };
  contribute(host, gr8rPlugin.id('worker'), self => {
    const { session } = self.registry(WorkerRuntime).value;
    const harness = self.registry(SessionHarness);
    const installed = self.writable<readonly Extension[]>([]);
    const desired = self.writable<readonly Extension[]>([]);
    self.contribute(HarnessPlugins, installed);
    const plugins = self.registry(HarnessPlugins);
    // Publish after Durable's harness opens, keeping the existing extension name, tool namespace, and replay.
    self.on(desired, async ({ value }, ctx) => {
      await until(harness, current => current !== undefined, ctx);
      installed.set(value);
    });

    let current: ThingId | undefined;
    thingHarness(self, Gr8rSettingsKind, held => {
      const nearest = held.findLast(({ granted }) => granted.has('read'));
      current = nearest?.thing;
      const read = nearest === undefined ? undefined : withTicks(nearest.ref, 'read');
      let extension: Extension | undefined;
      if (read?.enabled.value === true && nearest !== undefined) {
        const proxy = vaultedClient(session, nearest.thing);
        extension = createGr8rDurableExtensionWithPrimitives(primitives, {
          host: 'roam',
          createClient: (options = {}, env, ctx) => {
            if (current !== nearest.thing || nearest.ref.state.value.kind !== 'live' || withTicks(nearest.ref, 'read')?.enabled.value !== true) {
              throw forbidden('The Gr8r tool is no longer enabled in this session.');
            }
            const effective = {
              ...options,
              url: read.url.value ?? undefined,
              agent: options.agent ?? read.agent.value ?? undefined,
              timeoutMs: read.timeoutMs.value ?? undefined,
            };
            return read.tokenConfigured.value ? proxy(effective, env, ctx) : FetchGr8rClient.create(effective, env, ctx);
          },
        });
      }
      desired.set(extension === undefined ? [] : [extension]);
      return {
        ready: async ctx => {
          await until(plugins, value => value.get(GR8R_DURABLE_EXTENSION_NAME)?.value === extension, ctx);
        },
        ...(read === undefined ? {} : { again: againWhen([read.enabled], value => value) }),
      };
    });
  });
});
