import { readFileSync, unwatchFile, watchFile } from 'node:fs';
import { join, posix } from 'node:path';
import {
  allow,
  BACKGROUND_CONTEXT,
  bool,
  checkValue,
  constant,
  defineFacet,
  deny,
  forbidden,
  invalid,
  isChordError,
  keyed,
  method,
  nul,
  obj,
  opt,
  reportWarning,
  str,
  ThingId,
  union,
  type Context,
  type JsonValue,
  type MessageData,
  type PiRoamPrincipal,
  type Self,
  type Static,
} from '@earendil-works/pi-roam/v1';
import {
  callerKey,
  checkLocks,
  Gives,
  OneThing,
  policySnapshot,
  ServerRuntime,
  ThingKinds,
  thingServer,
  type Applied,
  type Converted,
  type FieldInput,
} from '@earendil-works/pi-roam/v1/server';
import { Secrets, MAX_SECRET_VALUE_BYTES, valueUnavailable, withSecret } from '@earendil-works/pi-roam/v1/server/secrets';
import { parseApiBase, DEFAULT_TIMEOUT_MS } from '../cli/client-helpers.js';
import { errorCode, isRecord, optStr, parseJson } from '../cli/json.js';
import { settingsMessages } from './messages.ts';
import { contributeSkills } from './own.ts';
import { gr8rPlugin } from './plugin.ts';
import {
  changes,
  configurable,
  defaults,
  fields,
  Gr8rProxy,
  Gr8rSettingsKind,
  settings,
  tokenChange,
  tokenOriginChanged,
  type Gr8rSettings,
} from './settings.ts';

// The vault lookup ID lives in this server-only document, never in the thing contract or policy values.
const vaultedToken = obj({ secretId: str(), tokenOrigin: str() });
const stored = obj({ value: settings, token: union([vaultedToken, nul()]), pushed: opt(changes) });
type Stored = Static<typeof stored>;
type SettingsPatch = { [K in keyof Gr8rSettings]?: Gr8rSettings[K] | undefined };
const initial: Stored = { value: defaults, token: null };
const Configurations = gr8rPlugin.document('configuration', {
  version: 1,
  schema: stored,
  keyed: true,
  persist: true,
  initial: () => ({ ...initial }),
  checkpointWhen: () => true,
});
const SettingsStore = gr8rPlugin.local('configuration', {
  version: 1,
  params: {},
  members: {
    configurations: keyed(stored),
    configure: method(obj({ thing: ThingId, patch: changes, fromFile: opt(bool()) })),
    fallbackTokenOrigin: fields.url,
    setToken: method(obj({ thing: ThingId, update: tokenChange })),
    clearToken: method(obj({ thing: ThingId })),
    retire: method(obj({ thing: ThingId })),
  },
});
const written: Applied = { kind: 'written' };
const MAX_PROXY_RESPONSE_BYTES = 16 * 1024 * 1024;

class ProxyResponseTooLargeError extends Error {
  constructor() {
    super('The Gr8r server response exceeded the maximum allowed size.');
  }
}

function policyUrl(value: JsonValue | undefined): string | null | undefined {
  return value === null || (typeof value === 'string' && parseApiBase(value) !== undefined) ? value : undefined;
}

function policyAgent(value: JsonValue | undefined): string | null | undefined {
  if (value === null) {
    return null;
  }
  const agent = typeof value === 'string' ? value.trim() : '';
  return agent === '' ? undefined : agent;
}

function filePatch(read: (key: keyof Gr8rSettings) => JsonValue | undefined): SettingsPatch {
  const enabled = read('enabled');
  const url = policyUrl(read('url'));
  const agent = policyAgent(read('agent'));
  const timeoutMs = read('timeoutMs');
  return {
    ...(typeof enabled === 'boolean' ? { enabled } : {}),
    ...(url === undefined ? {} : { url }),
    ...(agent === undefined ? {} : { agent }),
    ...(typeof timeoutMs === 'number' || timeoutMs === null ? { timeoutMs } : {}),
  };
}

function convertField<T extends JsonValue>(input: FieldInput | undefined, value: T | undefined, reason?: MessageData): Converted<T> | undefined {
  if (input?.kind === 'invalid') {
    return { kind: 'leftOut', why: input.why };
  }
  if (input === undefined) {
    return undefined;
  }
  if (value !== undefined) {
    return { kind: 'converted', value };
  }
  return reason === undefined ? undefined : { kind: 'leftOut', why: reason };
}

function convertPolicy(inputs: Partial<Record<keyof Gr8rSettings, FieldInput>>) {
  const patch = filePatch(field => {
    const input = inputs[field];
    return input?.kind === 'given' ? input.value : undefined;
  });
  const enabled = convertField(inputs.enabled, patch.enabled);
  const url = convertField(inputs.url, patch.url, settingsMessages.message('urlError'));
  const agent = convertField(inputs.agent, patch.agent, settingsMessages.message('agentError'));
  const timeoutMs = convertField(inputs.timeoutMs, patch.timeoutMs);
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(url === undefined ? {} : { url }),
    ...(agent === undefined ? {} : { agent }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

function settingsFile(self: Pick<Self<PiRoamPrincipal>, 'registry' | 'get' | 'derive'>) {
  const policy = policySnapshot(self);
  const kinds = self.registry(ThingKinds);
  const seed = self.get(OneThing, { kind: Gr8rSettingsKind.name }).thing;
  const file = self.derive([policy, kinds, seed], ([now, registered, thing]) => {
    const facts = registered.get(Gr8rSettingsKind.name)?.value.policy;
    const values = facts === undefined ? undefined : now?.compiled.of(facts)?.values;
    return { thing, patch: filePatch(field => values?.get(field)?.value) };
  });
  return {
    policy,
    file,
    forThing: (thing: ThingId) => (file.value.thing === thing ? file.value.patch : {}),
  };
}

function effectiveSettings(saved: Stored, file: SettingsPatch): Gr8rSettings {
  // Apply a new file value immediately, but keep a later edit once Roam has pushed that default.
  const effective = <K extends keyof Gr8rSettings>(field: K): Gr8rSettings[K] => {
    const configured = file[field];
    return configured === undefined || configured === saved.pushed?.[field] ? saved.value[field] : configured;
  };
  return { enabled: effective('enabled'), url: effective('url'), agent: effective('agent'), timeoutMs: effective('timeoutMs') };
}

function patchedSettings(saved: Stored, patch: SettingsPatch, file: SettingsPatch, fromFile = false): Stored {
  const pushed: SettingsPatch = { ...saved.pushed };
  function markPushed<K extends keyof Gr8rSettings>(field: K, changed: Gr8rSettings[K] | undefined): void {
    if (changed === undefined) {
      return;
    }
    if (fromFile) {
      pushed[field] = changed;
    } else if (saved.value[field] === file[field]) {
      // Roam can mark a matching locked field as pushed without calling our write hook.
      pushed[field] = saved.value[field];
    }
  }
  for (const field of configurable) {
    markPushed(field, patch[field]);
  }
  return { value: { ...saved.value, ...patch }, token: saved.token, pushed };
}

function fallbackConfigPath(home: string): string {
  const configuredPath = process.env['GR8R_CONFIG'] ?? '';
  const configHome = process.env['XDG_CONFIG_HOME'] ?? '';
  return configuredPath === '' ? join(configHome === '' ? join(home, '.config') : configHome, 'gr8r', 'config.json') : configuredPath;
}

function readFallbackConfig(home: string): Record<string, unknown> | undefined {
  let raw: string;
  try {
    raw = readFileSync(fallbackConfigPath(home), 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return undefined;
    }
    throw invalid('args', 'Could not read the Gr8r server URL. Set it in Roam Global Settings.');
  }
  let parsed: unknown;
  try {
    parsed = parseJson(raw);
  } catch {
    throw invalid('args', 'Could not read the Gr8r server URL. Set it in Roam Global Settings.');
  }
  if (!isRecord(parsed)) {
    throw invalid('args', 'Could not read the Gr8r server URL. Set it in Roam Global Settings.');
  }
  return parsed;
}

function configuredApiBase(url: string | null, home: string): string | undefined {
  let target = url ?? process.env['GR8R_URL'];
  if (target === undefined || target === '') {
    const config = readFallbackConfig(home);
    target = config === undefined ? undefined : optStr(config, 'url');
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

function vaultTarget(url: string | null, home: string) {
  try {
    const apiBase = vaultEndpoint(url, home);
    return { apiBase, origin: new URL(apiBase).origin };
  } catch {
    return null;
  }
}

async function cleanUpSupersededTokens(cleanup: () => Promise<unknown>): Promise<void> {
  try {
    await cleanup();
  } catch {
    reportWarning('Gr8r Studio: could not remove superseded vault tokens.', BACKGROUND_CONTEXT);
  }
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
    return JSON.stringify({ idempotencyKeys: decoded['idempotencyKeys'] === true, idempotencyReplayOnly: decoded['idempotencyReplayOnly'] === true });
  }
  const serializedToken = JSON.stringify(token).slice(1, -1);
  return text.includes(token) || (decoded !== undefined && JSON.stringify(decoded).includes(serializedToken)) ? '' : text;
}

function checkConnection(patch: Partial<Gr8rSettings>): void {
  if (patch.url !== undefined && policyUrl(patch.url) === undefined) {
    throw invalid('args', 'Enter an absolute HTTP or HTTPS URL without credentials or a query string.');
  }
  if (patch.agent !== undefined && policyAgent(patch.agent) === undefined) {
    throw invalid('args', 'Enter an agent name, or leave it blank.');
  }
}

function changedTokenOrigin() {
  return invalid('args', 'The Gr8r server changed. Check the Server URL before saving the token.', { code: tokenOriginChanged });
}

function requestTarget(apiBase: string, path: string) {
  if (!path.startsWith('/') || path.includes('\\') || /%(?:2f|5c)/iu.test(path)) {
    throw invalid('args', 'Invalid Gr8r API path.');
  }
  const base = new URL(apiBase);
  const target = new URL(apiBase + path);
  if (target.origin !== base.origin || !target.pathname.startsWith(`${base.pathname}/`) || target.hash !== '') {
    throw invalid('args', 'Invalid Gr8r API path.');
  }
  try {
    const relativePath = target.pathname.slice(base.pathname.length);
    for (const segment of relativePath.split('/')) {
      const decoded = decodeURIComponent(segment);
      if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
        throw invalid('args', 'Invalid Gr8r API path.');
      }
    }
    const route = posix.normalize(decodeURIComponent(relativePath));
    return { target, config: route === '/config' || route === '/config/' };
  } catch (error) {
    if (isChordError(error, 'invalid')) {
      throw error;
    }
    throw invalid('args', 'Invalid Gr8r API path.');
  }
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && /^\d+$/u.test(contentLength.trim()) && Number(contentLength.trim()) > maxBytes) {
    await response.body?.cancel();
    throw new ProxyResponseTooLargeError();
  }
  if (response.body === null) {
    return '';
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new ProxyResponseTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

export default defineFacet((host, facet) => {
  contributeSkills(facet);
  host.serve(SettingsStore, (_params, self) => {
    const configurations = self.document(Configurations);
    const { policy, forThing } = settingsFile(self);
    const secrets = self.get(Secrets, {});
    const runtime = self.registry(ServerRuntime);
    const fallbackTokenOrigin = self.writable<string | null>(null);
    self.open(
      async ctx => {
        await cleanUpSupersededTokens(async () => {
          // A stored token can be inactive without being superseded.
          for await (const key of configurations.keys(ctx)) {
            if (checkValue(ThingId, key) !== undefined) {
              continue;
            }
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checkValue(ThingId, key) === undefined establishes the ThingId brand.
            const thing = key as ThingId;
            const saved = await configurations.get(thing, ctx);
            if (saved !== undefined) {
              const tokens = saved.token === null ? [] : [saved.token.secretId];
              await cleanUpSupersededTokens(() => secrets.keepOnly({ thing, tokens }, ctx));
            }
          }
        });
        const refresh = () => {
          if (ctx.abortSignal?.aborted !== true) {
            fallbackTokenOrigin.set(vaultTarget(null, runtime.value.home)?.origin ?? null);
          }
        };
        const path = (process.env['GR8R_URL'] ?? '') === '' ? fallbackConfigPath(runtime.value.home) : undefined;
        if (path !== undefined) {
          // Observe the path even if the file has not been created or is replaced by a rename.
          watchFile(path, { interval: 250, persistent: false }, refresh);
        }
        refresh();
        return { path, refresh };
      },
      ({ path, refresh }) => {
        if (path !== undefined) {
          unwatchFile(path, refresh);
        }
      },
    );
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
    const editsOf = (from: Gr8rSettings, to: Gr8rSettings) => configurable.map(field => ({ field, from: from[field], to: to[field] }));
    return {
      configurations,
      fallbackTokenOrigin: self.derive([fallbackTokenOrigin], ([origin]) => origin),
      configure: ({ thing, patch, fromFile }, ctx) =>
        editSettings(thing, ctx, async () => {
          checkConnection(patch);
          const displacedToken = await self.tx(async tx => {
            const draft = await tx.draft(configurations, thing);
            const file = forThing(thing);
            const next = patchedSettings(draft, patch, file, fromFile);
            const edits = editsOf(draft.value, next.value);
            tx.check(() => checkLocks(policy, Gr8rSettingsKind.name, thing, edits, ctx));
            const binding = next.token;
            const displaced =
              patch.url !== undefined && binding !== null && vaultTarget(effectiveSettings(next, file).url, runtime.value.home)?.origin !== binding.tokenOrigin
                ? binding.secretId
                : null;
            draft.value = next.value;
            draft.pushed = next.pushed;
            if (displaced !== null) {
              draft.token = null;
            }
            return displaced;
          }, ctx);
          if (displacedToken !== null) {
            await cleanUpSupersededTokens(() => secrets.remove({ thing, token: displacedToken }, BACKGROUND_CONTEXT));
          }
          return null;
        }),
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
          const urlOf = (saved: Stored) => (patch.url === undefined ? effectiveSettings(saved, forThing(thing)).url : patch.url);
          const current = (await configurations.get(thing, BACKGROUND_CONTEXT)) ?? initial;
          const url = urlOf(current);
          let tokenOrigin: string | null = null;
          try {
            tokenOrigin = new URL(vaultEndpoint(url, runtime.value.home)).origin;
          } finally {
            if (url === null) {
              fallbackTokenOrigin.set(tokenOrigin);
            }
          }
          if (expectedOrigin !== tokenOrigin) {
            throw changedTokenOrigin();
          }
          const value = new TextEncoder().encode(input);
          try {
            const secretId = await secrets.put({ thing, value }, BACKGROUND_CONTEXT);
            try {
              await self.tx(async tx => {
                const draft = await tx.draft(configurations, thing);
                const next = patchedSettings(draft, patch, forThing(thing));
                const edits = editsOf(draft.value, next.value);
                tx.check(() => {
                  checkLocks(policy, Gr8rSettingsKind.name, thing, edits, ctx);
                  const liveUrl = urlOf(next);
                  const liveOrigin = vaultTarget(liveUrl, runtime.value.home)?.origin ?? null;
                  if (liveUrl === null) {
                    fallbackTokenOrigin.set(liveOrigin);
                  }
                  if (liveOrigin !== tokenOrigin) {
                    throw changedTokenOrigin();
                  }
                });
                draft.value = next.value;
                draft.pushed = next.pushed;
                draft.token = { secretId, tokenOrigin };
              }, BACKGROUND_CONTEXT);
            } catch (error) {
              await cleanUpSupersededTokens(() => secrets.remove({ thing, token: secretId }, BACKGROUND_CONTEXT));
              throw error;
            }
            await cleanUpSupersededTokens(() => secrets.keepOnly({ thing, tokens: [secretId] }, BACKGROUND_CONTEXT));
            return null;
          } catch (error) {
            if (isChordError(error, 'forbidden') || isChordError(error, 'invalid') || isChordError(error, 'unavailable')) {
              throw error;
            }
            // oxlint-disable-next-line eslint/preserve-caught-error -- The original vault error may include credentials.
            throw new Error('Could not save the Gr8r API token.');
          } finally {
            value.fill(0);
          }
        }),
      clearToken: ({ thing }, ctx) =>
        editSettings(thing, ctx, async () => {
          try {
            await self.tx(async tx => {
              const draft = await tx.draft(configurations, thing);
              draft.token = null;
            }, BACKGROUND_CONTEXT);
          } catch {
            throw new Error('Could not remove the Gr8r API token.');
          }
          await cleanUpSupersededTokens(() => secrets.keepOnly({ thing }, BACKGROUND_CONTEXT));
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
      const { file } = settingsFile(self);
      const runtime = self.registry(ServerRuntime);
      const value = self.derive([state, file, store.fallbackTokenOrigin], ([saved, policy, fallbackOrigin]) => {
        const connection = effectiveSettings(saved, policy.thing === thing ? policy.patch : {});
        const origin = connection.url === null ? fallbackOrigin : vaultTarget(connection.url, runtime.value.home)?.origin;
        return {
          ...connection,
          tokenConfigured: saved.token !== null && saved.token.tokenOrigin === origin,
          tokenSaved: saved.token !== null,
        };
      });
      const field = <K extends keyof typeof value.value>(key: K) => self.derive([value], ([effective]) => effective[key]);
      return {
        enabled: () => field('enabled'),
        url: () => field('url'),
        agent: () => field('agent'),
        timeoutMs: () => field('timeoutMs'),
        tokenConfigured: () => field('tokenConfigured'),
        tokenSaved: () => field('tokenSaved'),
        configure: (patch, ctx) => store.configure({ thing, patch }, ctx),
        fallbackTokenOrigin: () => store.fallbackTokenOrigin,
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
        messages: settingsMessages,
        convert: async (_thing, inputs) => convertPolicy(inputs),
        read: async (thing, ctx) => (await (await ctx.get(SettingsStore, {})).configurations.get(thing, ctx))?.value ?? defaults,
        apply: async (thing, patch, ctx) => {
          await (await ctx.get(SettingsStore, {})).configure({ thing, patch, fromFile: true }, ctx);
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
      const { forThing } = settingsFile(self);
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
        const saved = state.value;
        const { token } = saved;
        const value = effectiveSettings(saved, forThing(thing));
        if (!value.enabled) {
          throw forbidden('The Gr8r tool is no longer enabled in this session.');
        }
        if (token === null) {
          return { url: value.url, vault: null };
        }
        const target = vaultTarget(value.url, runtime.value.home);
        const vault =
          target?.origin === token.tokenOrigin ? { apiBase: target.apiBase, secretId: token.secretId, timeoutMs: value.timeoutMs ?? DEFAULT_TIMEOUT_MS } : null;
        return { url: value.url, vault };
      }
      return {
        endpoint: async () => {
          const { url, vault } = connection();
          return { apiBase: vault?.apiBase ?? null, url };
        },
        request: async ({ apiBase, method: verb, path, agent, idempotencyKey, body }, ctx) => {
          const { vault: current } = connection();
          if (current === null) {
            throw forbidden('The Gr8r server changed or its Roam token is no longer enabled. Start a new request.');
          }
          if (apiBase !== current.apiBase) {
            throw forbidden('The Gr8r server URL changed. Start a new request.');
          }
          const { target, config } = requestTarget(apiBase, path);
          const timeout = AbortSignal.timeout(current.timeoutMs);
          const signal = ctx.abortSignal === undefined ? timeout : AbortSignal.any([ctx.abortSignal, timeout]);
          const dispatch = { started: false };
          try {
            const result = await withSecret(
              secrets,
              { thing, token: current.secretId },
              async bytes => {
                // Reading the vault can yield while a policy or settings change takes effect.
                const { vault: live } = connection();
                if (live?.apiBase !== apiBase || live.secretId !== current.secretId) {
                  return null;
                }
                const token = new TextDecoder().decode(bytes);
                signal.throwIfAborted();
                dispatch.started = true;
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
                  text: safeResponse(await readBoundedText(response, MAX_PROXY_RESPONSE_BYTES), token, config),
                };
              },
              ctx,
            );
            if (result !== null) {
              return result;
            }
          } catch (error) {
            if (!dispatch.started) {
              if (isChordError(error, 'forbidden')) {
                throw error;
              }
              if (signal.aborted) {
                throw invalid('args', 'The Gr8r request stopped before it was sent.');
              }
              const reason = valueUnavailable(error)
                ? 'The Gr8r API token is unavailable. Replace or remove it in Roam Global Settings.'
                : 'Could not read the Gr8r API token. Try again.';
              throw invalid('args', reason);
            }
            ctx.abortSignal?.throwIfAborted();
            if (timeout.aborted) {
              throw new DOMException('The Gr8r server request timed out.', 'TimeoutError');
            }
            if (error instanceof ProxyResponseTooLargeError) {
              throw error;
            }
            // oxlint-disable-next-line eslint/preserve-caught-error -- The original error may include credentials.
            throw new Error('Could not reach the Gr8r server.');
          }
          throw forbidden('The Gr8r server URL or token changed. Start a new request.');
        },
      };
    },
    {
      admit: ({ session }, principal) =>
        constant(principal.kind === 'worker' && principal.session === session ? allow({}) : deny('Only the session worker can use the Gr8r proxy.')),
    },
  );
});
