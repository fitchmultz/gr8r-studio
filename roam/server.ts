import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  allow,
  BACKGROUND_CONTEXT,
  constant,
  defineFacet,
  deny,
  forbidden,
  invalid,
  keyed,
  method,
  nul,
  obj,
  str,
  ThingId,
  union,
  type Context,
  type Static,
} from '@earendil-works/pi-roam/v1';
import { callerKey, checkLocks, Gives, policySnapshot, ServerRuntime, thingServer, type Applied } from '@earendil-works/pi-roam/v1/server';
import { Secrets, MAX_SECRET_VALUE_BYTES, valueUnavailable, withSecret } from '@earendil-works/pi-roam/v1/server/secrets';
import { parseApiBase, DEFAULT_TIMEOUT_MS } from '../cli/client-helpers.js';
import { asRecord, errorCode, isRecord, optStr, parseJson } from '../cli/json.js';
import { contributeSkills } from './own.ts';
import { gr8rPlugin } from './plugin.ts';
import { changes, configurable, defaults, fields, Gr8rProxy, Gr8rSettingsKind, settings, tokenChange, type Gr8rSettings } from './settings.ts';

// The vault lookup ID lives in this server-only document, never in the thing contract or policy values.
const vaultedToken = obj({ secretId: str(), tokenOrigin: str() });
const stored = obj({ value: settings, token: union([vaultedToken, nul()]) });
const Configurations = gr8rPlugin.document('configuration', {
  version: 1,
  schema: stored,
  keyed: true,
  persist: true,
  initial: () => ({ value: defaults, token: null }),
  checkpointWhen: () => true,
});
const SettingsStore = gr8rPlugin.local('configuration', {
  version: 1,
  params: {},
  members: {
    configurations: keyed(stored),
    configure: method(obj({ thing: ThingId, patch: changes })),
    fallbackTokenOrigin: method(nul(), union([str(), nul()])),
    setToken: method(obj({ thing: ThingId, update: tokenChange })),
    clearToken: method(obj({ thing: ThingId })),
    retire: method(obj({ thing: ThingId })),
  },
});
const written: Applied = { kind: 'written' };

function configuredApiBase(url: string | null, home: string): string | undefined {
  let target = url ?? process.env.GR8R_URL;
  if (target === undefined || target === '') {
    const configuredPath = process.env.GR8R_CONFIG ?? '';
    const configHome = process.env.XDG_CONFIG_HOME ?? '';
    const path = configuredPath === '' ? join(configHome === '' ? join(home, '.config') : configHome, 'gr8r', 'config.json') : configuredPath;
    try {
      target = optStr(asRecord(parseJson(readFileSync(path, 'utf8'))), 'url');
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        throw invalid('args', 'Could not read the Gr8r server URL. Set it in Roam Global Settings.');
      }
    }
  }
  return target === undefined ? undefined : parseApiBase(target);
}

function vaultEndpoint(url: string | null, home: string): string {
  const apiBase = configuredApiBase(url, home);
  if (apiBase === undefined || !apiBase.startsWith('https://')) {
    throw invalid('args', 'A token stored in Roam requires an HTTPS Gr8r server URL.');
  }
  return apiBase;
}

function safeResponse(text: string, token: string, config: boolean): string {
  let decoded: unknown;
  try {
    decoded = parseJson(text);
  } catch {
    // Non-JSON responses are still useful HTTP error details, unless they reflect the credential.
  }
  if (config && isRecord(decoded)) {
    // The Gr8r /config response may include a bootstrap token. Only capabilities are needed here.
    return JSON.stringify({ idempotencyKeys: decoded.idempotencyKeys === true, idempotencyReplayOnly: decoded.idempotencyReplayOnly === true });
  }
  const serializedToken = JSON.stringify(token).slice(1, -1);
  return text.includes(token) || (decoded !== undefined && JSON.stringify(decoded).includes(serializedToken)) ? '' : text;
}

function checkConnection(patch: Partial<Gr8rSettings>): void {
  if (typeof patch.url === 'string' && parseApiBase(patch.url) === undefined) {
    throw invalid('args', 'Enter an absolute HTTP or HTTPS URL without credentials or a query string.');
  }
  if (typeof patch.agent === 'string' && patch.agent.trim() === '') {
    throw invalid('args', 'Enter an agent name, or leave it blank.');
  }
}

export default defineFacet((host, facet) => {
  contributeSkills(facet);
  host.serve(SettingsStore, (_params, self) => {
    const configurations = self.document(Configurations);
    const policy = policySnapshot(self);
    const secrets = self.get(Secrets, {});
    const runtime = self.registry(ServerRuntime);
    const pending = new Map<ThingId, Promise<null>>();
    async function editSettings(thing: ThingId, context: Context, edit: () => Promise<null>): Promise<null> {
      // Keep pointer updates and vault writes in order, including across two settings tabs.
      const next = (pending.get(thing) ?? Promise.resolve())
        .catch(() => undefined)
        .then(() => {
          context.abortSignal?.throwIfAborted();
          return edit();
        });
      pending.set(thing, next);
      try {
        return await next;
      } finally {
        if (pending.get(thing) === next) {
          pending.delete(thing);
        }
      }
    }
    function selectToken(thing: ThingId, token: Static<typeof vaultedToken> | null) {
      return self.tx(async tx => {
        const draft = await tx.draft(configurations, thing);
        draft.token = token;
        return null;
      }, BACKGROUND_CONTEXT);
    }
    const editsOf = (from: Gr8rSettings, to: Gr8rSettings) => configurable.map(field => ({ field, from: from[field], to: to[field] }));
    return {
      configurations,
      configure: ({ thing, patch }, ctx) =>
        editSettings(thing, ctx, async () => {
          checkConnection(patch);
          const current = (await configurations.get(thing, ctx))?.token ?? null;
          const apiBase = patch.url === undefined || current === null ? undefined : configuredApiBase(patch.url, runtime.value.home);
          const origin = apiBase === undefined ? undefined : new URL(apiBase).origin;
          const displaced = await self.tx(async tx => {
            const draft = await tx.draft(configurations, thing);
            const next = { ...draft.value, ...patch };
            const edits = editsOf(draft.value, next);
            tx.check(() => checkLocks(policy, Gr8rSettingsKind.name, thing, edits, ctx));
            draft.value = next;
            if (draft.token !== null && patch.url !== undefined && draft.token.tokenOrigin !== origin) {
              const { secretId } = draft.token;
              draft.token = null;
              return secretId;
            }
            return null;
          }, ctx);
          if (displaced !== null) {
            await secrets.remove({ thing, token: displaced }, BACKGROUND_CONTEXT);
          }
          return null;
        }),
      fallbackTokenOrigin: async () => {
        try {
          return new URL(vaultEndpoint(null, runtime.value.home)).origin;
        } catch {
          return null;
        }
      },
      setToken: ({ thing, update: { token, expectedOrigin, ...patch } }, ctx) =>
        editSettings(thing, ctx, async () => {
          checkConnection(patch);
          const input = token.trim();
          if (!/^[!-~]+$/u.test(input)) {
            throw invalid('args', 'Enter a Gr8r API token without spaces.');
          }
          if (input.length > MAX_SECRET_VALUE_BYTES) {
            throw invalid('args', 'The Gr8r API token is too long.');
          }
          const current = await configurations.get(thing, BACKGROUND_CONTEXT);
          const next = { ...(current?.value ?? defaults), ...patch };
          const tokenOrigin = new URL(vaultEndpoint(next.url, runtime.value.home)).origin;
          if (expectedOrigin !== undefined && expectedOrigin !== tokenOrigin) {
            throw invalid('args', 'The Gr8r server changed. Check the Server URL before saving the token.');
          }
          const value = new TextEncoder().encode(input);
          try {
            if (Object.keys(patch).length === 0 && current?.token?.tokenOrigin === tokenOrigin) {
              await secrets.replace({ thing, token: current.token.secretId, value }, BACKGROUND_CONTEXT);
            } else {
              const secretId = await secrets.put({ thing, value }, BACKGROUND_CONTEXT);
              try {
                await self.tx(async tx => {
                  const draft = await tx.draft(configurations, thing);
                  const edits = editsOf(draft.value, next);
                  tx.check(() => checkLocks(policy, Gr8rSettingsKind.name, thing, edits, ctx));
                  draft.value = next;
                  draft.token = { secretId, tokenOrigin };
                }, BACKGROUND_CONTEXT);
              } catch (error) {
                await secrets.remove({ thing, token: secretId }, BACKGROUND_CONTEXT);
                throw error;
              }
              await secrets.keepOnly({ thing, tokens: [secretId] }, BACKGROUND_CONTEXT);
            }
            return null;
          } catch {
            throw new Error('Could not save the Gr8r API token.');
          } finally {
            value.fill(0);
          }
        }),
      clearToken: ({ thing }, ctx) =>
        editSettings(thing, ctx, async () => {
          try {
            await secrets.keepOnly({ thing }, BACKGROUND_CONTEXT);
            await selectToken(thing, null);
          } catch {
            throw new Error('Could not remove the Gr8r API token.');
          }
          return null;
        }),
      retire: ({ thing }, ctx) =>
        editSettings(thing, ctx, async () => {
          await secrets.keepOnly({ thing }, BACKGROUND_CONTEXT);
          await configurations.retire(thing, BACKGROUND_CONTEXT);
          return null;
        }),
    };
  });

  thingServer(host, Gr8rSettingsKind, {
    implement: ({ thing, self }) => {
      const store = self.get(SettingsStore, {});
      const state = store.configurations.at(thing);
      const field = <K extends keyof Gr8rSettings>(key: K) => self.derive([state], ([{ value }]) => value[key]);
      return {
        enabled: () => field('enabled'),
        url: () => field('url'),
        agent: () => field('agent'),
        timeoutMs: () => field('timeoutMs'),
        tokenConfigured: () => self.derive([state], ([{ token }]) => token !== null),
        configure: (patch, ctx) => store.configure({ thing, patch }, ctx),
        fallbackTokenOrigin: ctx => store.fallbackTokenOrigin(ctx),
        setToken: (update, ctx) => store.setToken({ thing, update }, ctx),
        clearToken: ctx => store.clearToken({ thing }, ctx),
      };
    },
    making: async ({ thing, input }, ctx) => {
      await (await ctx.get(SettingsStore, {})).configure({ thing, patch: input }, ctx);
    },
    deleted: async (thing, ctx) => {
      await (await ctx.get(SettingsStore, {})).retire({ thing }, ctx);
    },
    policy: {
      value: {
        fields,
        read: async (thing, ctx) => (await (await ctx.get(SettingsStore, {})).configurations.get(thing, ctx))?.value ?? defaults,
        apply: async (thing, patch, ctx) => {
          await (await ctx.get(SettingsStore, {})).configure({ thing, patch }, ctx);
          return Object.fromEntries(Object.keys(patch).map(field => [field, written]));
        },
      },
      lock: { withholds: ['edit'] },
    },
  });

  host.serve(
    Gr8rProxy,
    ({ session, thing }, principal, _admitted, self) => {
      const grants = self.get(Gives, { workspace: session, callerKey: callerKey(principal) }).answers;
      const state = self.get(SettingsStore, {}).configurations.at(thing);
      const secrets = self.get(Secrets, {});
      const runtime = self.registry(ServerRuntime);
      function connection() {
        const given = grants.value[thing];
        if (
          given?.kind !== Gr8rSettingsKind.name ||
          !given.ticks.includes('read') ||
          Object.values(grants.value).some(row => row.kind === given.kind && row.depth < given.depth && row.ticks.includes('read'))
        ) {
          throw forbidden('These Gr8r Studio settings are not in effect for this session.');
        }
        const { value, token } = state.value;
        if (!value.enabled || token === null) {
          throw forbidden('The Gr8r tool or its Roam token is no longer enabled.');
        }
        const apiBase = vaultEndpoint(value.url, runtime.value.home);
        if (new URL(apiBase).origin !== token.tokenOrigin) {
          throw forbidden('The Gr8r server changed. Replace or remove its API token in Roam Global Settings.');
        }
        return { apiBase, secretId: token.secretId, timeoutMs: value.timeoutMs ?? DEFAULT_TIMEOUT_MS };
      }
      return {
        endpoint: async () => connection().apiBase,
        request: async ({ apiBase, method: verb, path, agent, idempotencyKey, body }, ctx) => {
          const current = connection();
          if (apiBase !== current.apiBase) {
            throw forbidden('The Gr8r server URL changed. Start a new request.');
          }
          const base = new URL(apiBase);
          const target = new URL(apiBase + path);
          if (!path.startsWith('/') || target.origin !== base.origin || !target.pathname.startsWith(`${base.pathname}/`) || target.hash !== '') {
            throw invalid('args', 'Invalid Gr8r API path.');
          }
          const config = target.pathname.replace(/\/+$/u, '') === `${base.pathname}/config`;
          const timeout = AbortSignal.timeout(current.timeoutMs);
          const signal = ctx.abortSignal === undefined ? timeout : AbortSignal.any([ctx.abortSignal, timeout]);
          try {
            return await withSecret(
              secrets,
              { thing, token: current.secretId },
              async bytes => {
                const token = new TextDecoder().decode(bytes);
                const response = await fetch(target, {
                  method: verb,
                  headers: {
                    accept: 'application/json',
                    authorization: `Bearer ${token}`,
                    ...(agent === undefined ? {} : { 'x-gr8r-agent': agent }),
                    ...(idempotencyKey === undefined ? {} : { 'idempotency-key': idempotencyKey }),
                    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
                  },
                  ...(body === undefined ? {} : { body }),
                  redirect: 'error',
                  signal,
                });
                const contentType = response.headers.get('content-type');
                return {
                  status: response.status,
                  contentType: contentType?.includes(token) === true ? null : contentType,
                  text: safeResponse(await response.text(), token, config),
                };
              },
              ctx,
            );
          } catch (error) {
            ctx.abortSignal?.throwIfAborted();
            if (timeout.aborted) {
              throw new DOMException('The Gr8r server request timed out.', 'TimeoutError');
            }
            const reason = valueUnavailable(error)
              ? 'The Gr8r API token is unavailable. Replace or remove it in Roam Global Settings.'
              : 'Could not reach the Gr8r server.';
            // oxlint-disable-next-line eslint/preserve-caught-error -- The original error may include credentials.
            throw new Error(reason);
          }
        },
      };
    },
    {
      admit: ({ session }, principal) =>
        constant(principal.kind === 'worker' && principal.session === session ? allow({}) : deny('Only the session worker can use the Gr8r proxy.')),
    },
  );
});
