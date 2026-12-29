import { admin, bool, int, method, nul, obj, opt, Server, SessionId, str, ThingId, union, viewer, type Static } from '@earendil-works/pi-roam/v1';
import { AgentTools } from '@earendil-works/pi-roam/v1/harness';
import { settingsMessages } from './messages.ts';
import { gr8rPlugin } from './plugin.ts';

export const fields = {
  enabled: bool(),
  url: union([str({ min: 1 }), nul()]),
  agent: union([str({ min: 1 }), nul()]),
  // Node's timers support delays up to 2^31 - 1 milliseconds.
  timeoutMs: union([int({ min: 1, max: 2_147_483_647 }), nul()]),
};

export const settings = obj(fields);
export type Gr8rSettings = Static<typeof settings>;
export const defaults: Gr8rSettings = { enabled: true, url: null, agent: null, timeoutMs: null };
const connectionChanges = {
  url: opt(fields.url),
  agent: opt(fields.agent),
  timeoutMs: opt(fields.timeoutMs),
};
export const changes = obj({ enabled: opt(fields.enabled), ...connectionChanges });
export const tokenChange = obj({ token: str(), expectedOrigin: str({ min: 1 }), ...connectionChanges });
export const tokenOriginChanged = 'token-origin-changed';
export const configurable = ['enabled', 'url', 'agent', 'timeoutMs'] as const;
export const settingsRead = [...configurable, 'tokenConfigured'] as const;

export const Gr8rSettingsKind = gr8rPlugin.thing('settings', {
  implements: AgentTools,
  version: 1,
  make: { atLeast: admin },
  placeAtLeast: admin,
  override: true,
  state: { ...fields, tokenConfigured: bool(), tokenSaved: bool(), fallbackTokenOrigin: fields.url },
  methods: {
    configure: method(changes),
    setToken: method(tokenChange),
    clearToken: method(),
  },
  ticks: {
    read: { label: settingsMessages.message('read'), gives: settingsRead, atLeast: viewer },
    readTokenDestination: {
      label: settingsMessages.message('readTokenDestination'),
      gives: ['fallbackTokenOrigin', 'tokenSaved'],
      for: 'people',
      atLeast: admin,
    },
    edit: {
      label: settingsMessages.message('edit'),
      gives: ['read', 'readTokenDestination', 'configure', 'setToken', 'clearToken'],
      for: 'people',
      atLeast: admin,
    },
  },
  input: changes,
  seed: { name: 'Gr8r Studio', input: {} },
});

export const Gr8rProxy = gr8rPlugin.remote('proxy', {
  version: 1,
  params: { session: SessionId, thing: ThingId },
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    endpoint: method(obj({}), obj({ apiBase: fields.url, url: fields.url })),
    request: method(
      obj({
        apiBase: str(),
        method: str(),
        path: str(),
        agent: opt(str()),
        idempotencyKey: opt(str()),
        body: opt(str()),
      }),
      obj({ status: int(), text: str(), contentType: union([str(), nul()]) }),
    ),
  },
});
