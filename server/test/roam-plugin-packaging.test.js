import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { stageRoamPlugin } from './roam-fixture.js';

const { defineRegistry } = await import('@earendil-works/chord');
const { BACKGROUND_CONTEXT: context } = await import('@earendil-works/chord/context');
const { testPlugin } = await import('@earendil-works/chord/plugins');
const { ServerRuntime } = await import('@earendil-works/pi-roam/v1/server');
const { ids, testServer } = await import('@earendil-works/pi-roam/v1/testing');

const root = fileURLToPath(new URL('../../', import.meta.url));

await test('the Roam plugin checker reports no errors or warnings', async () => {
  const cli = fileURLToPath(new URL('../../../pi-roam.js', import.meta.resolve('@earendil-works/pi-roam/v1')));
  const { stdout } = await promisify(execFile)(process.execPath, [cli, 'plugin', 'check', '--json', '.'], { cwd: root });
  assert.equal(stdout.trim(), '[]');
});

await test('Roam builds the worker and browser facets from a clean plugin source', async t => {
  const { directory: source, close } = await stageRoamPlugin();
  const cleanup = new AsyncDisposableStack();
  cleanup.defer(close);
  t.after(() => cleanup.disposeAsync());
  const server = await testServer({ plugins: [source] }, context);
  cleanup.defer(() => server.close(context));
  const runtime = await server.host.registry(ServerRuntime, context);
  const worker = (await runtime.value.workerScripts(context)).find(({ plugin }) => plugin.dir.endsWith('/roam'));
  assert.ok(worker);
  assert.equal(worker.built.kind, 'script');
  assert.ok(worker.built.inputs.some(input => input.file.endsWith('/roam/worker.ts')));
  const page = await fetch(`http://127.0.0.1:${server.port}/`);
  const scripts = (await page.text()).match(/src="([^"]*plugins\.[^"]+\.js)"/u)?.[1];
  assert.ok(scripts !== undefined);
  const bundle = await fetch(new URL(scripts, page.url));
  assert.deepEqual(server.errors, []);
  assert.ok((await bundle.text()).includes('data-gr8r-card'));
});

await test('Roam contributes the bundled Gr8r Studio skill before and during a session', async t => {
  const PluginSkills = defineRegistry('pi.prompt.plugin-skills', { version: 1 });
  const WorkerRuntime = defineRegistry('test.gr8r.worker-runtime', { version: 1 });
  const modules = {
    '@earendil-works/pi-roam/v1': await import('@earendil-works/pi-roam/v1'),
    '@earendil-works/pi-roam/v1/harness': await import('@earendil-works/pi-roam/v1/harness'),
    '@earendil-works/pi-roam/v1/prompt': { PluginSkills },
    '@earendil-works/pi-roam/v1/server': await import('@earendil-works/pi-roam/v1/server'),
    '@earendil-works/pi-roam/v1/server/secrets': await import('@earendil-works/pi-roam/v1/server/secrets'),
    '@earendil-works/pi-roam/v1/worker': { ...(await import('@earendil-works/pi-roam/v1/worker')), WorkerRuntime },
    '@earendil-works/pi-roam/v1/worker/harness': await import('@earendil-works/pi-roam/v1/worker/harness'),
  };
  const api = { name: '@earendil-works/pi-roam', versions: ['v1'] };
  const text = await readFile(join(root, 'skills/gr8r-studio/SKILL.md'), 'utf8');
  const session = ids.session('skills');
  for (const kind of ['server', 'worker']) {
    const facet = await testPlugin(
      join(root, 'roam'),
      {
        kind,
        modules,
        api,
        principal: kind === 'server' ? { kind: 'server' } : { kind: 'worker', session },
        ...(kind === 'server' ? { address: modules['@earendil-works/pi-roam/v1'].Server() } : {}),
        stubs: [
          {
            name: 'pi.test-worker',
            facet: {
              setup(host) {
                host.serve(WorkerRuntime, { compose: () => ({ session }) });
              },
            },
          },
        ],
      },
      context,
    );
    t.after(() => facet.close(context));
    const entries = facet.contributions(PluginSkills);
    assert.equal(entries.length, 1, kind);
    assert.deepEqual(entries[0]?.value, [{ id: 'gr8r-studio', text }], kind);
  }
});
