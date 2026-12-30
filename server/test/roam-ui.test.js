import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { asRecord } from '../../cli/json.js';
import { GR8R_ACTIONS } from '../../extensions/gr8r-schema.js';
import { isAction, messages } from '../../roam/messages.ts';
import { stageRoamPlugin } from './roam-fixture.js';

/** @import { NestedCall, ToolCall, ToolCard } from '@earendil-works/pi-roam/v1/web/transcript' */
/** @import { JsonObject } from '@earendil-works/pi-roam/v1' */
/** @typedef {Required<Pick<ToolCard, 'describe' | 'running' | 'description' | 'failure' | 'summary' | 'detail' | 'callDetail' | 'input'>>} Gr8rCard */

const { createHost, createLanguage, defineRegistry } = await import('@earendil-works/chord');
const { testPlugin } = await import('@earendil-works/chord/plugins');
const { BACKGROUND_CONTEXT: context } = await import('@earendil-works/chord/context');
const { HostProvider } = await import('@earendil-works/chord/react');
const { ids, testServer } = await import('@earendil-works/pi-roam/v1/testing');
const { ServerRuntime } = await import('@earendil-works/pi-roam/v1/server');
const { createElement } = await import('react');
const { renderToStaticMarkup } = await import('react-dom/server');
const { createServer } = await import('vite');
const root = fileURLToPath(new URL('../../', import.meta.url));
const de = messages.in(createLanguage('de', { catalogs: new Map(), own: new Map(), locales: ['de'] }, report => assert.fail(`${report.kind}: ${report.key}`)));

await test('the German tool card catalog has the same keys as English', () => {
  const en = messages.translations.find(translation => translation.locale === 'en');
  const german = messages.translations.find(translation => translation.locale === 'de');
  assert.ok(en && german);
  assert.deepEqual(Object.keys(german.messages).sort(), Object.keys(en.messages).sort());
});

await test('the Roam plugin checker reports no errors or warnings', async () => {
  const cli = fileURLToPath(new URL('../../../pi-roam.js', import.meta.resolve('@earendil-works/pi-roam/v1')));
  const { stdout } = await promisify(execFile)(process.execPath, [cli, 'plugin', 'check', '--json', '.'], { cwd: root });
  assert.equal(stdout.trim(), '[]');
});

/** @param {JsonObject} args @param {Partial<ToolCall>} [fields] @returns {ToolCall} */
function call(args, fields) {
  return {
    name: 'gr8r',
    session: ids.session('gr8r'),
    toolCall: '1',
    args: { kind: 'object', value: args },
    status: 'done',
    output: '',
    diagnostics: [],
    images: [],
    ...fields,
  };
}

await test('Roam builds the worker and browser facets from a clean plugin source', async t => {
  const { directory: source, close } = await stageRoamPlugin();
  t.after(close);
  const server = await testServer({ plugins: [source] }, context);
  t.after(() => server.close(context));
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

/** @param {unknown} value @returns {value is Gr8rCard} */
function isCard(value) {
  const card = asRecord(value);
  return ['describe', 'running', 'description', 'failure', 'summary', 'detail', 'callDetail', 'input'].every(key => typeof card[key] === 'function');
}

await test('Gr8r transcript cards', async t => {
  const host = createHost({ onError: error => assert.fail(error.kind) });
  t.after(() => host.close(context));
  const vite = await createServer({ root, configFile: false, server: { middlewareMode: true, watch: null, hmr: false }, optimizeDeps: { noDiscovery: true } });
  t.after(() => vite.close());
  /** @type {unknown} */
  const card = (await vite.ssrLoadModule('/roam/gr8r-card.tsx'))['gr8rToolCard'];
  assert.ok(isCard(card));
  /** @param {ToolCall} tool */
  const render = tool => renderToStaticMarkup(createElement(HostProvider, { host }, createElement(card.detail, { call: tool })));
  /** @param {NestedCall} nested */
  const renderNested = nested => renderToStaticMarkup(createElement(HostProvider, { host }, createElement(card.callDetail, { call: nested })));

  await t.test('every supported action has localized titles, past and running lines, and a second line', () => {
    /** @type {Record<string, [string, string, string, string]>} */
    const words = {
      status: ['Workspace status', 'Status des Arbeitsbereichs', 'Checked workspace status', 'Checking workspace status'],
      projects: ['Projects', 'Projekte', 'Listed projects', 'Listing projects'],
      tasks: ['Tasks', 'Aufgaben', 'Listed tasks in AA', 'Listing tasks in AA'],
      task_view: ['Task details', 'Aufgabendetails', 'Viewed AA-12', 'Viewing AA-12'],
      task_create: ['Create task', 'Aufgabe erstellen', 'Created Launch', 'Creating Launch'],
      task_update: ['Update task', 'Aufgabe aktualisieren', 'Updated AA-12', 'Updating AA-12'],
      task_claim: ['Claim task', 'Aufgabe übernehmen', 'Claimed AA-12', 'Claiming AA-12'],
      task_release: ['Release task', 'Übernahme aufheben', 'Released AA-12', 'Releasing AA-12'],
      task_done: ['Complete task', 'Aufgabe abschließen', 'Completed AA-12', 'Completing AA-12'],
      task_cancel: ['Cancel task', 'Aufgabe abbrechen', 'Canceled AA-12', 'Canceling AA-12'],
      subtask_done: ['Complete subtask', 'Teilaufgabe abschließen', 'Completed subtasks on AA-12', 'Completing subtasks on AA-12'],
      comment_add: ['Add comment', 'Kommentar hinzufügen', 'Commented on AA-12', 'Commenting on AA-12'],
      comment_update: ['Edit comment', 'Kommentar bearbeiten', 'Edited a comment on AA-12', 'Editing a comment on AA-12'],
      doc_view: ['View document', 'Dokument ansehen', 'Viewed guide', 'Viewing guide'],
      doc_upsert: ['Save document', 'Dokument speichern', 'Saved guide', 'Saving guide'],
      inbox: ['Inbox', 'Posteingang', 'Checked the inbox for AA', 'Checking the inbox for AA'],
      search: ['Search', 'Suche', 'Searched for rocket', 'Searching for rocket'],
    };
    for (const action of GR8R_ACTIONS) {
      const expected = words[action];
      assert.ok(expected, action);
      assert.ok(isAction(action), action);
      const tool = call({ action, project: 'AA', keys: ['AA-12'], title: 'Launch', doc: 'guide', query: 'rocket' }, { output: 'Result\nBody' });
      assert.equal(de('actionTitle', action), expected[1]);
      assert.equal(messages.render(card.describe(tool).verb), expected[2]);
      assert.equal(messages.render(card.running(tool).verb), expected[3]);
      assert.equal(card.description(tool), 'Result');
      assert.equal(card.input(tool), null);
      assert.ok(render(tool).includes(`>${expected[0]}<`));
    }
    assert.equal(messages.render(card.describe(call({ action: 'task_done', keys: ['AA-1', 'AA-2'] })).verb), 'Completed 2 tasks');
    const cut = call({}, { args: { kind: 'cut', text: '{"action":"task_update"' }, subject: { action: 'task_update', keyCount: 120 } });
    assert.equal(messages.render(card.describe(cut).verb), 'Updated 120 tasks');
    assert.equal(messages.render(card.running(call({ action: 'task_update' })).verb), 'Updating a task');
    assert.equal(messages.render(card.running(call({ action: 'constructor' })).verb), 'Using Gr8r Studio');
    assert.equal(messages.render(card.describe(call({}, { args: { kind: 'cut', text: '{"action":"task_' } })).verb), 'Used Gr8r Studio');
    assert.equal(messages.render(card.summary(1, 'first').message), 'Ran 1 Gr8r action');
    assert.equal(messages.render(card.summary(3, 'later').message), 'ran 3 Gr8r actions');
    assert.equal(de.render(card.summary(1, 'first').message), '1 Gr8r-Aktion ausgeführt');
    assert.equal(de.render(card.summary(1234, 'later').message), '1.234 Gr8r-Aktionen ausgeführt');
    const filters = card.description(call({ action: 'tasks', status: 'open', ready: true }));
    assert.ok(filters !== undefined && typeof filters !== 'string');
    assert.equal(messages.render(filters), 'open · Ready');
  });

  await t.test('headings use trimmed targets or the number of distinct tasks, never both', () => {
    const keys = [' AA-1 ', 'AA-2', 'AA-1', ' '];
    for (const [action, past, running] of /** @type {const} */ ([
      ['comment_add', 'Commented on 2 tasks', 'Commenting on 2 tasks'],
      ['comment_update', 'Edited comments on 2 tasks', 'Editing comments on 2 tasks'],
      ['subtask_done', 'Completed subtasks on 2 tasks', 'Completing subtasks on 2 tasks'],
    ])) {
      const tool = call({ action, keys });
      assert.equal(messages.render(card.describe(tool).verb), past);
      assert.equal(messages.render(card.running(tool).verb), running);
    }
    assert.equal(messages.render(card.describe(call({ action: 'task_create', title: ' Launch ', keys })).verb), 'Created Launch');
    assert.equal(messages.render(card.describe(call({ action: 'task_create', keys })).verb), 'Created a task');
    assert.equal(messages.render(card.describe(call({ action: 'tasks', project: '  AA  ' })).verb), 'Listed tasks in AA');
    const doc = call({ action: 'doc_upsert', project: '   ', slug: '   ', doc: ' guide ' });
    assert.equal(messages.render(card.describe(doc).verb), 'Saved guide');
    assert.equal(card.describe(doc).object, 'guide');
    assert.equal(de.render(card.describe(doc).verb), 'Dokument „guide“ gespeichert');
    assert.equal(de.render(card.running(call({ action: 'comment_update', keys })).verb), 'Kommentare zu 2 Aufgaben werden bearbeitet');
    assert.equal(de.render(card.running(call({ action: 'task_update' })).verb), 'Aufgabe wird aktualisiert');
    assert.doesNotMatch(render(doc), /> +</u);
  });

  await t.test('maps failures without repeating the failure badge as a subtitle', () => {
    const cases = /** @type {const} */ ({
      400: ['Invalid request', 'Gr8r Studio did not accept the request details', 'Gr8r Studio konnte die Angaben in der Anfrage nicht verarbeiten'],
      401: ['Authentication required', 'Sign in to Gr8r Studio or check your permissions', 'Bei Gr8r Studio anmelden oder Zugriffsrechte prüfen'],
      403: ['Authentication required', 'Sign in to Gr8r Studio or check your permissions', 'Bei Gr8r Studio anmelden oder Zugriffsrechte prüfen'],
      404: ['Not found', 'The requested item was not found', 'Der gesuchte Eintrag wurde nicht gefunden'],
      409: ['Conflict', 'The change conflicts with what is in the workspace', 'Die Änderung passt nicht zum aktuellen Stand im Arbeitsbereich'],
      500: ['Request failed', 'Gr8r Studio could not finish the request', 'Die Anfrage an Gr8r Studio konnte nicht abgeschlossen werden'],
    });
    for (const [status, [legacy, english, german]] of Object.entries(cases)) {
      const tool = call({ action: 'task_claim' }, { status: 'error', details: { httpStatus: Number(status) } });
      const failure = card.failure(tool);
      assert.ok(failure);
      assert.equal(messages.render(failure), english);
      assert.equal(de.render(failure), german);
      assert.equal(card.description(tool), undefined);
      for (const text of [`HTTP ${status}`, legacy]) {
        const settled = call({ action: 'task_claim' }, { status: 'error', output: `task_claim failed: ${text}` });
        const badge = card.failure(settled);
        assert.ok(badge);
        assert.equal(messages.render(badge), english);
        assert.equal(de.render(badge), german);
        assert.equal(card.description(settled), undefined);
        assert.equal(render(settled).match(/>Error</gu)?.length, 1);
      }
    }
    for (const [output, expected] of Object.entries({
      'Task AA-409 not found': 'The requested item was not found',
      'Task 409: HTTP 401': 'Sign in to Gr8r Studio or check your permissions',
      'Task 409: connection lost': 'Gr8r Studio could not finish the request',
      'Task already claimed': 'The change conflicts with what is in the workspace',
      'Bad request': 'Gr8r Studio did not accept the request details',
      'Invalid task key': 'Gr8r Studio did not accept the request details',
    })) {
      const badge = card.failure(call({ action: 'task_view' }, { status: 'error', output }));
      assert.ok(badge);
      assert.equal(messages.render(badge), expected);
    }
  });

  await t.test('keeps the uncertainty warning after codemode drops live details and retains only error text', () => {
    const details = { apiBase: 'https://original.example/api', httpStatus: 409, operationId: 12 };
    const tool = call(
      { action: 'comment_add', keys: ['AA-12'], text: 'Please check.' },
      { status: 'error', details: { ...details, outcomeUnknown: true }, diagnostics: [{ severity: 'error', message: 'Connection lost' }] },
    );
    const failure = card.failure(tool);
    assert.ok(failure);
    assert.equal(messages.render(failure), 'Could not confirm the change');
    assert.equal(de.render(failure), 'Die Änderung konnte nicht bestätigt werden');
    assert.equal(card.description(tool), undefined);
    assert.deepEqual(card.description({ ...tool, status: 'done' }), failure);
    const cards = [render(tool)];
    for (const reason of [
      `interrupted after dispatch. Inspect ${details.apiBase}.`,
      `outcome is uncertain. Restore or use ${details.apiBase}, then verify.`,
      `outcome is unknown. The configured endpoint changed from ${details.apiBase} to https://other.example/api.`,
    ]) {
      const error = `comment_add ${reason}\nConnection lost`;
      cards.push(renderNested({ name: tool.name, args: tool.args, session: tool.session, depth: 1, toolCall: '1/c1', status: 'error', error }));
      // Roam passes the nested error as output to ToolCard.failure.
      const badge = card.failure(call({}, { status: 'error', output: error }));
      assert.ok(badge);
      assert.equal(messages.render(badge), 'Could not confirm the change');
    }
    for (const markup of cards) {
      assert.match(markup, /data-gr8r-uncertain=""/u);
      assert.match(markup, /data-semantic="warning"/u);
      assert.match(markup, /Check the workspace used for this request before trying again/u);
      assert.match(markup, /Workspace to check: https:\/\/original.example\/api</u);
      assert.match(markup, />Check workspace</u);
      assert.match(markup, /data-gr8r-section="comment".*Please check\./su);
      assert.match(markup, /data-gr8r-section="error".*Connection lost/su);
    }
    assert.doesNotMatch(render(call({ action: 'doc_view' }, { output: 'The outcome is unknown' })), /data-gr8r-uncertain/u);
  });

  await t.test('only settled nested calls without retained content explain the missing output', () => {
    const tool = call({ action: 'status' });
    const nested = { ...tool, depth: 1 };
    const missing = /Roam did not save the result for this step\./u;
    assert.match(renderNested(nested), missing);
    assert.doesNotMatch(render(tool), missing);
    assert.doesNotMatch(renderNested({ ...nested, status: 'running' }), missing);
    assert.doesNotMatch(renderNested({ ...nested, args: call({ action: 'comment_add', text: 'Ready' }).args }), missing);
  });

  await t.test('keeps mutation text selectable, omits repeated bodies, and previews the first 12 lines', () => {
    const task = render(
      call({ action: 'task_update', keys: ['AA-12'], description: 'Plan', appendDescription: 'Next step', comment: 'Ready' }, { output: 'Updated\nPlan' }),
    );
    assert.doesNotMatch(task, /data-gr8r-section="description"/u);
    assert.match(task, /Appended description.*Next step/su);
    assert.match(task, /Comment.*Ready/su);
    const lines = Array.from({ length: 13 }, (_, index) => `Line ${index + 1}`).join('\n');
    const doc = render(call({ action: 'doc_upsert', slug: 'roster', body: lines }));
    assert.match(doc, /roster.*Document body.*Line 12.*Show more/su);
    assert.doesNotMatch(doc.replaceAll(/<[^>]+>/gu, ''), /Line 13/u);
    const paged = render(call({ action: 'doc_view', doc: 'guide' }, { details: { page: { offset: 120, shownLines: 120, totalLines: 340 } }, output: lines }));
    assert.match(paged, /Lines 121-240 of 340.*data-gr8r-output="".*Line 12.*Show more/su);
    assert.doesNotMatch(paged.replaceAll(/<[^>]+>/gu, ''), /Line 13/u);
    assert.match(render(call({ action: 'task_view' }, { details: { truncated: true } })), /More lines available/u);
  });

  await t.test('prefers intact arguments and falls back to the bounded subject for cut arguments', () => {
    const body = `${'Full document body '.repeat(20)}END_OF_BODY`;
    const intact = render(call({ action: 'doc_upsert', slug: 'guide', body }, { subject: { action: 'doc_upsert', slug: 'guide', body: 'Compact preview' } }));
    assert.match(intact, /data-gr8r-action="doc_upsert"/u);
    assert.match(intact, /Full document body Full document body/u);
    assert.match(intact, /END_OF_BODY/u);
    assert.doesNotMatch(intact, /Compact preview/u);
    assert.doesNotMatch(intact, /data-gr8r-preview|Document body \(preview\)/u);
    const cut = render(
      call(
        {},
        {
          args: { kind: 'cut', text: '{"action":"doc_upsert","body":"' },
          subject: { action: 'doc_upsert', slug: 'guide', body: 'Compact preview from subject' },
        },
      ),
    );
    assert.match(cut, /data-gr8r-action="doc_upsert"/u);
    assert.match(cut, /guide/u);
    assert.match(cut, /Compact preview from subject/u);
    assert.match(cut, /data-gr8r-preview=""/u);
    assert.match(cut, /aria-label="Document body \(preview\)"/u);
    assert.match(cut, /aria-label="Copy Document body \(preview\)"/u);
  });

  await t.test('settled script calls use validated keys and flags even when the raw request fits', () => {
    const view = call({ action: 'task_view', keys: 'AA-12' }, { subject: { action: 'task_view', keys: ['AA-12'] } });
    assert.equal(messages.render(card.describe(view).verb), 'Viewed AA-12');
    assert.match(renderNested({ ...view, depth: 1 }), /AA-12/u);
    const tasks = call({ action: 'tasks', ready: 'true' }, { subject: { action: 'tasks', ready: true } });
    assert.match(renderNested({ ...tasks, depth: 1 }), /Ready/u);
  });

  await t.test('keeps read filters visible after output arrives and includes type and archived', () => {
    const tasks = render(
      call(
        { action: 'tasks', status: 'open', priority: 'high', assignee: 'me', ready: true, archived: true, query: 'needle' },
        { output: 'Task AA-12 [todo] First' },
      ),
    );
    assert.match(tasks, /data-gr8r-filters=""/u);
    assert.match(tasks, /open · high priority · Assigned to me · Ready · Include archived · needle/u);
    const inbox = render(call({ action: 'inbox', unread: true, type: 'blocker' }, { output: 'Inbox (1 unread)' }));
    assert.match(inbox, /data-gr8r-filters=""/u);
    assert.match(inbox, /Unread · Type: blocker/u);
  });

  await t.test('translates German filter values and leaves workspace names and search text intact', () => {
    const tasks = card.description(
      call({ action: 'tasks', status: 'open, progress', priority: 'high, urgent', assignee: 'Max', ready: true, archived: true, query: 'Launch' }),
    );
    assert.ok(tasks !== undefined && typeof tasks !== 'string');
    assert.equal(
      de.render(tasks),
      'Offen, In Arbeit · Priorität: hoch, dringend · Zugewiesen an Max · Bereit zur Bearbeitung · Auch archivierte Einträge · Launch',
    );
    const inbox = card.description(call({ action: 'inbox', unread: true, type: 'blocker, mention' }));
    assert.ok(inbox !== undefined && typeof inbox !== 'string');
    assert.equal(de.render(inbox), 'Ungelesen · Typ: Benötigt Rückmeldung, Erwähnung');
  });

  await t.test('shows subtask notes and initial subtasks with distinct accessible section names', () => {
    const note = render(call({ action: 'subtask_done', keys: ['AA-12'], targets: ['1'], note: 'Checked output' }));
    assert.match(note, /data-gr8r-section="note"/u);
    assert.match(note, /aria-label="Subtask note"/u);
    assert.match(note, /Checked output/u);
    const created = render(call({ action: 'task_create', project: 'AA', title: 'Launch', subtasks: ['Build', 'Verify'] }));
    assert.match(created, /data-gr8r-section="subtasks"/u);
    assert.match(created, /aria-label="Initial subtasks"/u);
    assert.match(created, /- Build.*- Verify/su);
    const comment = 'C\n'.repeat(13);
    const description = 'D\n'.repeat(13);
    const named = render(call({ action: 'task_update', keys: ['AA-12'], comment, description }, { output: 'Updated' }));
    assert.match(named, /aria-label="Copy Comment"/u);
    assert.match(named, /aria-label="Copy Description"/u);
    assert.match(named, /aria-label="Copy Result"/u);
    assert.match(named, /Show more Comment/u);
    assert.match(named, /Show more Description/u);
  });

  await t.test('shows a running line while pending or running without output', () => {
    /** @type {Array<ToolCall['status']>} */
    const statuses = ['pending', 'running'];
    for (const status of statuses) {
      assert.match(render(call({ action: 'task_view', keys: ['AA-12'] }, { status })), /Running…/u);
    }
    assert.doesNotMatch(render(call({ action: 'task_view', keys: ['AA-12'] }, { status: 'done' })), /Running…/u);
  });

  await t.test('describes failed, interrupted, and cancelled mutations without claiming success', () => {
    /** @type {Array<[JsonObject, ToolCall['status'], string, string]>} */
    const cases = [
      [{ action: 'task_create', title: 'Launch' }, 'error', 'Tried to create Launch', 'Versucht, Aufgabe „Launch“ zu erstellen'],
      [{ action: 'task_claim', keys: ['AA-12'] }, 'error', 'Tried to claim AA-12', 'Versucht, Aufgabe AA-12 zu übernehmen'],
      [{ action: 'doc_upsert', slug: 'guide' }, 'interrupted', 'Tried to save guide', 'Versucht, Dokument „guide“ zu speichern'],
      [{ action: 'task_update', keys: ['AA-12'] }, 'cancelled', 'Tried to update AA-12', 'Versucht, Aufgabe AA-12 zu aktualisieren'],
      [{ action: 'task_update' }, 'error', 'Tried to update a task', 'Versucht, eine Aufgabe zu aktualisieren'],
      [{ action: 'doc_upsert' }, 'error', 'Tried to save a document', 'Versucht, ein Dokument zu speichern'],
      [{ action: 'comment_add' }, 'error', 'Tried to comment on a task', 'Versucht, einen Kommentar hinzuzufügen'],
      [{ action: 'task_update', keys: ['AA-1', 'AA-2'] }, 'error', 'Tried to update 2 tasks', 'Versucht, 2 Aufgaben zu aktualisieren'],
      [{ action: 'task_release', keys: ['AA-12'] }, 'error', 'Tried to release AA-12', 'Versucht, Übernahme der Aufgabe AA-12 aufzuheben'],
    ];
    for (const [args, status, english, german] of cases) {
      const { verb } = card.describe(call(args, { status }));
      assert.equal(messages.render(verb), english);
      assert.equal(de.render(verb), german);
    }
    assert.equal(messages.render(card.describe(call({ action: 'task_create', title: 'Launch' }, { status: 'done' })).verb), 'Created Launch');
  });
});
