import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { asRecord, isOutcomeUnknown, parseJson } from '../../cli/json.js';
import { FetchGr8rClient } from '../../extensions/durable/index.js';

/** @import { RequestListener } from 'node:http' */
/** @import { DurableOptions } from '../../extensions/durable/core.js' */

const { BACKGROUND_CONTEXT: context } = await import('@earendil-works/chord/context');
const { FileError } = await import('@earendil-works/pi-durable/env');

/** @param {Parameters<typeof fetch>[0]} input */
function inputUrl(input) {
  if (typeof input === 'string') {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

/** @param {unknown} result @param {string[]} [calls] */
function configEnv(result, calls) {
  return {
    /** @param {string} path */
    readTextFile: path => {
      calls?.push(path);
      return Promise.resolve(result);
    },
  };
}

await test('server URL validation accepts fragments and rejects query strings, non-HTTP protocols, and embedded credentials without echoing secrets', () => {
  for (const url of ['https://example.invalid?workspace=one', 'ftp://example.invalid']) {
    assert.throws(() => new FetchGr8rClient({ url, env: {} }), /Invalid Gr8r server URL.*omit query strings/u);
  }
  assert.equal(new FetchGr8rClient({ url: 'https://example.invalid/#workspace', env: {} }).apiBase, 'https://example.invalid/api');
  assert.equal(new FetchGr8rClient({ url: 'https://example.invalid/workspace/api#tasks', env: {} }).apiBase, 'https://example.invalid/workspace/api');
  for (const url of ['https://private-user@example.invalid', 'https://:private-password@example.invalid']) {
    assert.throws(
      () => new FetchGr8rClient({ url, env: {} }),
      error => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /GR8R_TOKEN/u);
        assert.doesNotMatch(error.message, /private-|example\.invalid/u);
        return true;
      },
    );
  }
});

await test('idempotency probes distinguish unsupported servers from aborts and temporary failures', async () => {
  const unavailable = new FetchGr8rClient({
    url: 'https://example.invalid',
    env: {},
    fetch: () => Promise.resolve(new Response('Unavailable', { status: 503 })),
  });
  await assert.rejects(unavailable.supportsIdempotencyKeys(AbortSignal.abort()), { name: 'AbortError' });
  await assert.rejects(unavailable.supportsIdempotencyReplayOnly(AbortSignal.abort()), { name: 'AbortError' });
  await assert.rejects(unavailable.supportsIdempotencyKeys(), /503/u);
  await assert.rejects(unavailable.supportsIdempotencyReplayOnly(), /503/u);

  /** @type {Array<[number, Record<string, unknown>, boolean, boolean]>} */
  const cases = [
    [200, {}, false, false],
    [404, {}, false, false],
    [405, {}, false, false],
    [200, { idempotencyKeys: true }, true, false],
    [200, { idempotencyReplayOnly: true }, false, false],
    [200, { idempotencyKeys: true, idempotencyReplayOnly: true }, true, true],
  ];
  for (const [status, body, keys, replayOnly] of cases) {
    const client = new FetchGr8rClient({
      url: 'https://example.invalid',
      env: {},
      fetch: () => Promise.resolve(Response.json(body, { status })),
    });
    assert.equal(await client.supportsIdempotencyKeys(), keys);
    assert.equal(await client.supportsIdempotencyReplayOnly(), replayOnly);
  }
});

await test('FetchGr8rClient.taskViews aborts sibling fetches on failure and reports the first error in argument order', async () => {
  /** @type {Map<string, PromiseWithResolvers<Response>>} */
  const pending = new Map();
  /** @type {PromiseWithResolvers<void>} */
  const hangAborted = Promise.withResolvers();
  /** @type {string[]} */
  const requested = [];
  const client = new FetchGr8rClient({
    url: 'https://example.invalid',
    token: 'test',
    env: {},
    fetch: (input, init) => {
      const key = inputUrl(input).split('/').at(-1) ?? '';
      requested.push(key);
      if (key === 'hang') {
        return new Promise((_resolve, reject) => {
          const signal = init?.signal;
          const abort = () => {
            hangAborted.resolve();
            reject(new DOMException('Aborted', 'AbortError'));
          };
          if (signal?.aborted === true) {
            abort();
            return;
          }
          signal?.addEventListener('abort', abort, { once: true });
        });
      }
      /** @type {PromiseWithResolvers<Response>} */
      const deferred = Promise.withResolvers();
      pending.set(key, deferred);
      if (pending.has('a') && pending.has('b')) {
        pending.get('b')?.resolve(Response.json({ rev: 2 }));
        pending.get('a')?.resolve(Response.json({ rev: 1 }));
        pending.clear();
      }
      if (pending.has('first') && pending.has('second') && requested.includes('hang')) {
        pending.get('second')?.resolve(Response.json({ error: 'second' }, { status: 404 }));
        pending.get('first')?.resolve(Response.json({ error: 'first' }, { status: 404 }));
      }
      return deferred.promise;
    },
  });

  assert.deepEqual(await client.taskViews(['a', 'b']), [{ rev: 1 }, { rev: 2 }]);
  await assert.rejects(client.taskViews(['first', 'second', 'hang', '\ud800', 'fifth', 'sixth', 'batch2']), {
    status: 404,
    message: 'first',
  });
  await hangAborted.promise;
  assert.equal(requested.includes('batch2'), false);
});

await test('fetch rejects an HTML write response even with HTTP 200, distinguishing pre-dispatch aborts', async () => {
  const client = new FetchGr8rClient({
    token: 'local',
    env: {},
    url: 'https://example.invalid',
    fetch: () => Promise.resolve(new Response('<html>', { headers: { 'content-type': 'text/html' } })),
  });
  await assert.rejects(client.request('POST', '/tasks', {}), error => {
    assert.equal(isOutcomeUnknown(error), true);
    assert.match(String(error), /Invalid JSON.*text\/html/u);
    return true;
  });
  await assert.rejects(client.request('POST', '/tasks', {}, AbortSignal.abort()), error => !isOutcomeUnknown(error));
});

await test('worker config fills missing URL and token independently without sending a token to the default URL', async () => {
  const saved = { url: 'https://saved.invalid', token: 'saved-token' };
  /** @type {string[]} */
  const calls = [];
  const savedEnv = configEnv({ ok: true, value: JSON.stringify(saved) }, calls);

  const fromConfig = await FetchGr8rClient.create(
    {
      env: { GR8R_TOKEN: 'unpaired-env-token' },
      fetch: (input, init) => {
        assert.equal(input, `${saved.url}/api/projects`);
        assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${saved.token}`);
        return Promise.resolve(Response.json({ projects: [] }));
      },
    },
    savedEnv,
    context,
  );
  assert.equal(fromConfig.apiBase, `${saved.url}/api`);
  assert.deepEqual(await fromConfig.request('GET', '/projects'), { projects: [] });

  let fetchCalls = 0;
  const missingEnv = configEnv({ ok: false, error: new FileError('not_found', 'Missing') });
  await assert.rejects(
    FetchGr8rClient.create(
      {
        env: { GR8R_TOKEN: 'worker-secret-token' },
        fetch: () => {
          fetchCalls += 1;
          return Promise.resolve(Response.json({ rev: 1, projects: [] }));
        },
      },
      missingEnv,
      context,
    ),
    /Gr8r token has no server URL/u,
  );
  assert.throws(() => new FetchGr8rClient({ token: 'worker-secret-token', env: {} }), /Gr8r token has no server URL/u);
  assert.equal(fetchCalls, 0);

  const tokenOnlyEnv = configEnv({ ok: true, value: JSON.stringify({ url: '', token: 'saved-config-token' }) });
  await assert.rejects(FetchGr8rClient.create({ env: {} }, tokenOnlyEnv, context), /Gr8r token has no server URL/u);

  const emptyUrlEnv = configEnv({ ok: true, value: JSON.stringify({ url: '' }) });
  const emptySavedUrl = await FetchGr8rClient.create({ env: {}, defaultUrl: 'https://fallback.invalid' }, emptyUrlEnv, context);
  assert.equal(emptySavedUrl.apiBase, 'https://fallback.invalid/api');

  const pathOverride = await FetchGr8rClient.create(
    {
      env: { GR8R_URL: `${saved.url}/other-path` },
      fetch: (input, init) => {
        assert.equal(input, `${saved.url}/other-path/api/projects`);
        assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${saved.token}`);
        return Promise.resolve(Response.json({ projects: [] }));
      },
    },
    savedEnv,
    context,
  );
  assert.deepEqual(await pathOverride.request('GET', '/projects'), { projects: [] });
  await FetchGr8rClient.create({ env: { GR8R_URL: saved.url, GR8R_TOKEN: saved.token } }, savedEnv, context);
  assert.deepEqual(calls, ['~/.config/gr8r/config.json', '~/.config/gr8r/config.json']);
});

await test('origin overrides only reuse saved or environment tokens from the same origin', async () => {
  const url = 'https://second.invalid';
  for (const savedUrl of ['https://first.invalid', 'https://second.invalid/old-path', undefined]) {
    const sameOrigin = savedUrl === 'https://second.invalid/old-path';
    /** @type {Array<string | null>} */
    const authorized = [];
    const client = await FetchGr8rClient.create(
      {
        url,
        env: {},
        fetch: (input, init) => {
          const auth = new Headers(init?.headers).get('authorization');
          if (input === `${url}/api/config`) {
            assert.equal(sameOrigin, false);
            assert.equal(auth, null);
            return Promise.resolve(Response.json({ token: 'bootstrapped-token' }));
          }
          assert.equal(input, `${url}/api/projects`);
          authorized.push(auth);
          return Promise.resolve(Response.json({ projects: [] }));
        },
      },
      configEnv({ ok: true, value: JSON.stringify({ url: savedUrl, token: 'saved-token' }) }),
      context,
    );
    assert.deepEqual(await client.request('GET', '/projects'), { projects: [] });
    assert.deepEqual(authorized, [sameOrigin ? 'Bearer saved-token' : 'Bearer bootstrapped-token']);
  }

  for (const envUrl of ['https://old.invalid', 'https://second.invalid/same-origin', undefined]) {
    const sameOrigin = envUrl === 'https://second.invalid/same-origin';
    /** @type {DurableOptions} */
    const options = {
      url,
      env: { GR8R_TOKEN: 'worker-env-token', GR8R_URL: envUrl },
      fetch: (input, init) => {
        const auth = new Headers(init?.headers).get('authorization');
        if (input === `${url}/api/config`) {
          assert.equal(sameOrigin, false);
          assert.equal(auth, null);
          return Promise.resolve(Response.json({ token: 'new-origin-token' }));
        }
        assert.equal(input, `${url}/api/projects`);
        assert.equal(auth, sameOrigin ? 'Bearer worker-env-token' : 'Bearer new-origin-token');
        return Promise.resolve(Response.json({ projects: [] }));
      },
    };
    assert.deepEqual(await (await FetchGr8rClient.create(options)).request('GET', '/projects'), { projects: [] });
    assert.deepEqual(await new FetchGr8rClient(options).request('GET', '/projects'), { projects: [] });
  }
});

await test('optional worker config errors fail closed without an explicit URL, bootstrap with one, and always propagate aborts', async () => {
  const explicitUrl = 'https://explicit.invalid';
  for (const result of [
    { ok: true, value: '{' },
    { ok: false, error: new FileError('permission_denied', 'Permission denied') },
  ]) {
    /** @type {Array<[string, string | null]>} */
    const requests = [];
    const client = await FetchGr8rClient.create(
      {
        url: explicitUrl,
        env: {},
        fetch: (input, init) => {
          const target = inputUrl(input);
          requests.push([target, new Headers(init?.headers).get('authorization')]);
          return Promise.resolve(Response.json(target === `${explicitUrl}/api/config` ? { token: 'bootstrap-test-token' } : { projects: [] }));
        },
      },
      configEnv(result),
      context,
    );
    assert.deepEqual(await client.request('GET', '/projects'), { projects: [] });
    assert.deepEqual(requests, [
      [`${explicitUrl}/api/config`, null],
      [`${explicitUrl}/api/projects`, 'Bearer bootstrap-test-token'],
    ]);
  }
  await assert.rejects(FetchGr8rClient.create({ url: explicitUrl, env: {} }, configEnv({ ok: false, error: new FileError('aborted', 'Aborted') }), context), {
    name: 'AbortError',
  });

  const fallbackOptions = { env: { GR8R_CONFIG: '/config/gr8r.json' }, defaultUrl: 'https://fallback.invalid' };
  const missing = configEnv({ ok: false, error: new FileError('not_found', 'Missing') });
  assert.equal((await FetchGr8rClient.create(fallbackOptions, missing, context)).apiBase, 'https://fallback.invalid/api');
  const denied = configEnv({ ok: false, error: new FileError('permission_denied', 'Permission denied') });
  await assert.rejects(FetchGr8rClient.create(fallbackOptions, denied, context), /\/config\/gr8r\.json: Permission denied/u);
  const malformed = configEnv({ ok: true, value: '{' });
  await assert.rejects(FetchGr8rClient.create(fallbackOptions, malformed, context), /Invalid JSON in Gr8r config at \/config\/gr8r\.json/u);
});

await test('authorizedRequest negotiates JSON and treats pre-dispatch proxy refusals as definitive write failures', async () => {
  const okClient = new FetchGr8rClient({
    url: 'https://proxy.invalid',
    env: {},
    authorizedRequest: ({ headers }) => {
      assert.equal(new Headers(headers).get('accept'), 'application/json');
      return Promise.resolve({ status: 200, contentType: 'application/json', text: '{"ok":true}' });
    },
  });
  assert.deepEqual(await okClient.request('GET', '/tasks'), { ok: true });

  for (const code of ['invalid', 'forbidden']) {
    const refusal = Object.assign(new Error('The Gr8r server URL changed. Start a new request.'), { code });
    const client = new FetchGr8rClient({
      url: 'https://proxy.invalid',
      env: {},
      authorizedRequest: () => Promise.reject(refusal),
    });
    await assert.rejects(client.request('POST', '/tasks', {}), error => error === refusal && !isOutcomeUnknown(error));
  }
});

await test('durable replay envelopes use the canonical /api path under prefixed base URLs', async () => {
  /** @type {{ url: string; body: Record<string, unknown> } | undefined} */
  let captured;
  const client = new FetchGr8rClient({
    url: 'https://host.example/gr8r',
    token: 'test',
    env: {},
    fetch: (input, init) => {
      captured = { url: inputUrl(input), body: asRecord(parseJson(typeof init?.body === 'string' ? init.body : '{}')) };
      return Promise.resolve(Response.json({ rev: 1, task: { key: 'AA-201' } }));
    },
  });
  await client.request('PATCH', '/tasks/AA-201', { title: 'Updated' }, undefined, { idempotencyKey: 'idem-prefix', replayOnly: true });
  assert.ok(captured);
  assert.equal(captured.url, 'https://host.example/gr8r/api/idempotency/replay');
  assert.equal(captured.body['path'], '/api/tasks/AA-201');
  assert.equal(captured.body['method'], 'PATCH');
});

await test('aborting one Durable request does not cancel a shared token bootstrap', { timeout: 2000 }, async () => {
  /** @type {PromiseWithResolvers<Response>} */
  const bootstrap = Promise.withResolvers();
  let bootstrapCount = 0;
  const client = new FetchGr8rClient({
    url: 'https://example.invalid',
    env: {},
    fetch: async (input, init) => {
      if (typeof input === 'string' && input.endsWith('/config')) {
        bootstrapCount += 1;
        const signal = init?.signal;
        assert.ok(signal);
        signal.throwIfAborted();
        const abort = () => bootstrap.reject(new Error('Token bootstrap aborted'));
        signal.addEventListener('abort', abort, { once: true });
        try {
          return await bootstrap.promise;
        } finally {
          signal.removeEventListener('abort', abort);
        }
      }
      return Response.json({ authorization: new Headers(init?.headers).get('authorization') });
    },
  });
  const caller = new AbortController();
  const first = client.request('GET', '/tasks', undefined, caller.signal);
  const second = client.request('GET', '/tasks');
  const results = Promise.allSettled([first, second]);
  const cancelled = assert.rejects(first, { name: 'AbortError' });
  caller.abort();
  await cancelled;
  bootstrap.resolve(Response.json({ token: 'shared-token' }));
  await results;
  assert.deepEqual(await second, { authorization: 'Bearer shared-token' });
  assert.equal(bootstrapCount, 1);
});

await test('token refresh retains explicit tokens, avoids resending unchanged tokens, and never retries replay-only after a keys-only rollback', async () => {
  /** @type {Array<string | null>} */
  const headers = [];
  const explicit = new FetchGr8rClient({
    url: 'https://example.invalid',
    token: 'original',
    env: {},
    fetch: (input, init) => {
      if (typeof input === 'string' && input.endsWith('/config')) {
        return Promise.resolve(Response.json({ authRequired: true }));
      }
      headers.push(new Headers(init?.headers).get('authorization'));
      return Promise.resolve(Response.json({ error: 'Access denied' }, { status: 403 }));
    },
  });
  for (let call = 0; call < 2; call++) {
    await assert.rejects(explicit.request('GET', '/tasks'), { status: 403, payload: { error: 'Access denied' } });
  }
  assert.deepEqual(headers, ['Bearer original', 'Bearer original']);

  for (const status of [401, 403]) {
    let requests = 0;
    const unchanged = new FetchGr8rClient({
      url: 'https://example.invalid',
      env: {},
      fetch: input => {
        if (typeof input === 'string' && input.endsWith('/config')) {
          return Promise.resolve(Response.json({ token: 'unchanged' }));
        }
        requests += 1;
        return Promise.resolve(Response.json({ error: 'Access denied' }, { status }));
      },
    });
    await assert.rejects(unchanged.request('POST', '/tasks', {}), { status, payload: { error: 'Access denied' } });
    assert.equal(requests, 1);
  }

  let configCalls = 0;
  let replayCalls = 0;
  const rolledBack = new FetchGr8rClient({
    url: 'https://example.invalid',
    env: {},
    fetch: (input, init) => {
      const { pathname } = new URL(inputUrl(input));
      if (pathname === '/api/config') {
        configCalls += 1;
        return Promise.resolve(
          Response.json(
            configCalls === 1 ? { token: 'token-1', idempotencyKeys: true, idempotencyReplayOnly: true } : { token: 'token-2', idempotencyKeys: true },
          ),
        );
      }
      assert.equal(pathname, '/api/idempotency/replay');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer token-1');
      replayCalls += 1;
      return Promise.resolve(Response.json({ error: 'Token rotated' }, { status: 401 }));
    },
  });
  assert.equal(await rolledBack.supportsIdempotencyReplayOnly(), true);
  await assert.rejects(rolledBack.request('POST', '/tasks', { title: 'Rollback rotation' }, undefined, { idempotencyKey: 'idem-rollback', replayOnly: true }), {
    status: 401,
    payload: { error: 'Token rotated' },
  });
  assert.equal(configCalls, 2);
  assert.equal(replayCalls, 1);
});

await test('fetch rejects 307/308 redirects on both discovery and writes before contacting the redirect target', async t => {
  /** @param {RequestListener} handler */
  async function listen(handler) {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(
      () =>
        new Promise(resolve => {
          server.close(() => {
            resolve(undefined);
          });
        }),
    );
    const addr = server.address();
    assert.ok(addr !== null && typeof addr !== 'string');
    return `http://127.0.0.1:${addr.port}`;
  }

  let targetHits = 0;
  const targetBase = await listen((_req, res) => {
    targetHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ idempotencyKeys: true, rev: 1, task: { key: 'BB-1' } }));
  });
  const redirectBase = await listen((req, res) => {
    res.writeHead(req.method === 'GET' ? 307 : 308, { location: `${targetBase}${req.url ?? ''}` });
    res.end();
  });

  const client = new FetchGr8rClient({ url: redirectBase, token: 'secret', env: {} });
  await assert.rejects(client.supportsIdempotencyKeys());
  await assert.rejects(client.supportsIdempotencyReplayOnly());
  await assert.rejects(client.request('POST', '/tasks', { project: 'AA', title: 'Redirected write' }), error => isOutcomeUnknown(error));
  assert.equal(targetHits, 0);
});
