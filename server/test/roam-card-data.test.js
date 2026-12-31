import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GR8R_ACTIONS } from '../../extensions/gr8r-schema.js';
import { cardData, description, failure, label } from '../../roam/card-data.ts';
import { isAction, messages, settingsMessages } from '../../roam/messages.ts';

/** @import { JsonObject } from '@earendil-works/pi-roam/v1' */
/** @import { NestedCall, ToolCall } from '@earendil-works/pi-roam/v1/web/transcript' */

const { createLanguage } = await import('@earendil-works/chord');
const { ids } = await import('@earendil-works/pi-roam/v1/testing');

const de = messages.in(createLanguage('de', { catalogs: new Map(), own: new Map(), locales: ['de'] }, report => assert.fail(`${report.kind}: ${report.key}`)));
const base = { name: 'gr8r', session: ids.session('gr8r'), status: /** @type {const} */ ('done') };

/** @param {JsonObject} args @param {Partial<ToolCall>} [fields] @returns {ToolCall} */
const call = (args, fields) => ({ ...base, toolCall: '1', args: { kind: 'object', value: args }, output: '', diagnostics: [], images: [], ...fields });

/** @param {JsonObject} args @param {Partial<NestedCall>} [fields] @returns {NestedCall} */
const nestedCall = (args, fields) => ({ ...base, toolCall: '1/c1', args: { kind: 'object', value: args }, depth: 1, ...fields });

await test('English and German Roam message catalogs have identical keys', () => {
  for (const catalog of [messages, settingsMessages]) {
    const en = catalog.translations.find(translation => translation.locale === 'en');
    const german = catalog.translations.find(translation => translation.locale === 'de');
    assert.ok(en && german);
    assert.deepEqual(new Set(Object.keys(german.messages)), new Set(Object.keys(en.messages)));
  }
});

await test('labels cover every Gr8r action, target deduplication, pluralization, fallbacks, and failed tenses', () => {
  for (const action of GR8R_ACTIONS) {
    assert.ok(isAction(action), action);
    const tool = call({ action, project: 'AA', keys: ['AA-12'], title: 'Launch', doc: 'guide', query: 'rocket' }, { output: 'Result\nBody' });
    assert.ok(messages.render(messages.message('actionTitle', action)).length > 0, action);
    assert.ok(de('actionTitle', action).length > 0, action);
    for (const verb of [label(tool, 'describe').verb, label(tool, 'running').verb, label({ ...tool, status: 'error' }, 'describe').verb]) {
      assert.ok(messages.render(verb).length > 0 && de.render(verb).length > 0, action);
    }
    assert.equal(description(tool), 'Result');
  }

  const keys = [' AA-1 ', 'AA-2', 'AA-1', ' '];
  assert.equal(messages.render(label(call({ action: 'task_done', keys }), 'describe').verb), 'Completed 2 tasks');
  assert.equal(messages.render(label(call({ action: 'comment_update', keys }), 'describe').verb), 'Edited comments on 2 tasks');
  assert.equal(de.render(label(call({ action: 'comment_update', keys }), 'running').verb), 'Kommentare zu 2 Aufgaben werden bearbeitet');

  const cut = call({}, { args: { kind: 'cut', text: '{"action":"task_update"' }, subject: { action: 'task_update', keyCount: 120 } });
  assert.equal(messages.render(label(cut, 'describe').verb), 'Updated 120 tasks');
  assert.equal(messages.render(label(call({ action: 'task_create', keys }), 'describe').verb), 'Created a task');
  assert.equal(messages.render(label(call({ action: 'task_update' }), 'running').verb), 'Updating a task');
  assert.equal(de.render(label(call({ action: 'task_update' }), 'running').verb), 'Aufgabe wird aktualisiert');
  assert.equal(messages.render(label(call({ action: 'constructor' }), 'running').verb), 'Using Gr8r Studio');
  assert.equal(messages.render(label(call({}, { args: { kind: 'cut', text: '{"action":"task_' } }), 'describe').verb), 'Used Gr8r Studio');

  const doc = call({ action: 'doc_upsert', project: '   ', slug: '   ', doc: ' guide ' });
  assert.equal(messages.render(label(doc, 'describe').verb), 'Saved guide');
  assert.equal(label(doc, 'describe').object, 'guide');
  assert.equal(de.render(label(doc, 'describe').verb), 'Dokument „guide“ gespeichert');
  assert.deepEqual(cardData(doc).targets, ['guide']);

  assert.equal(messages.render(messages.message('summary', 1, 'first')), 'Ran 1 Gr8r action');
  assert.equal(messages.render(messages.message('summary', 3, 'later')), 'ran 3 Gr8r actions');
  assert.equal(de.render(messages.message('summary', 1234, 'later')), '1.234 Gr8r-Aktionen ausgeführt');

  /** @type {Array<[JsonObject, ToolCall['status'], string, string]>} */
  const failedCases = [
    [{ action: 'task_create', title: 'Launch' }, 'error', 'Tried to create Launch', 'Versucht, Aufgabe „Launch“ zu erstellen'],
    [{ action: 'doc_upsert', slug: 'guide' }, 'interrupted', 'Tried to save guide', 'Versucht, Dokument „guide“ zu speichern'],
    [{ action: 'task_update', keys: ['AA-1', 'AA-2'] }, 'cancelled', 'Tried to update 2 tasks', 'Versucht, 2 Aufgaben zu aktualisieren'],
    [{ action: 'task_release', keys: ['AA-12'] }, 'error', 'Tried to release AA-12', 'Versucht, Übernahme der Aufgabe AA-12 aufzuheben'],
  ];
  for (const [args, status, english, german] of failedCases) {
    const { verb } = label(call(args, { status }), 'describe');
    assert.equal(messages.render(verb), english);
    assert.equal(de.render(verb), german);
  }
  assert.equal(messages.render(label(call({ action: 'task_create', title: 'Launch' }), 'describe').verb), 'Created Launch');
});

await test('failure mapping classifies HTTP statuses and error text without repeating a subtitle', () => {
  const statusCases = /** @type {const} */ ({
    400: ['Gr8r Studio did not accept the request details', 'Gr8r Studio konnte die Angaben in der Anfrage nicht verarbeiten'],
    401: ['Sign in to Gr8r Studio or check your permissions', 'Bei Gr8r Studio anmelden oder Zugriffsrechte prüfen'],
    403: ['Sign in to Gr8r Studio or check your permissions', 'Bei Gr8r Studio anmelden oder Zugriffsrechte prüfen'],
    404: ['The requested item was not found', 'Der gesuchte Eintrag wurde nicht gefunden'],
    409: ['The change conflicts with what is in the workspace', 'Die Änderung passt nicht zum aktuellen Stand im Arbeitsbereich'],
    500: ['Gr8r Studio could not finish the request', 'Die Anfrage an Gr8r Studio konnte nicht abgeschlossen werden'],
  });
  for (const [status, [english, german]] of Object.entries(statusCases)) {
    const tool = call({ action: 'task_claim' }, { status: 'error', details: { httpStatus: Number(status) } });
    assert.equal(messages.render(failure(tool)), english);
    assert.equal(de.render(failure(tool)), german);
    assert.equal(description(tool), undefined);
  }

  for (const [output, expected] of Object.entries({
    'task_claim failed: HTTP 409': 'The change conflicts with what is in the workspace',
    'Task AA-409 not found': 'The requested item was not found',
    'Task 409: HTTP 401': 'Sign in to Gr8r Studio or check your permissions',
    'Task 409: connection lost': 'Gr8r Studio could not finish the request',
    'Task already claimed': 'The change conflicts with what is in the workspace',
    'Invalid task key': 'Gr8r Studio did not accept the request details',
  })) {
    const tool = call({ action: 'task_view' }, { status: 'error', output });
    assert.equal(messages.render(failure(tool)), expected);
    assert.equal(description(tool), undefined);
  }
});

await test('uncertain writes survive codemode stripping live details without false positives on reads', () => {
  const apiBase = 'https://original.example/api';
  const tool = call(
    { action: 'comment_add', keys: ['AA-12'], text: 'Please check.' },
    {
      status: 'error',
      details: { apiBase, httpStatus: 409, operationId: 12, outcomeUnknown: true },
      diagnostics: [{ severity: 'error', message: 'Connection lost' }],
    },
  );
  const badge = failure(tool);
  assert.equal(messages.render(badge), 'Could not confirm the change');
  assert.equal(de.render(badge), 'Die Änderung konnte nicht bestätigt werden');
  assert.equal(description(tool), undefined);
  assert.deepEqual(description({ ...tool, status: 'done' }), badge);
  const live = cardData(tool);
  assert.equal(live.uncertain, true);
  assert.equal(live.apiBase, apiBase);
  assert.equal(live.output, 'Connection lost');

  for (const reason of [
    `interrupted after dispatch. Inspect ${apiBase}.`,
    `outcome is uncertain. Restore or use ${apiBase}, then verify.`,
    `outcome is unknown. The configured endpoint changed from ${apiBase} to https://other.example/api.`,
  ]) {
    const error = `comment_add ${reason}\nConnection lost`;
    const nested = cardData(nestedCall({ action: 'comment_add', keys: ['AA-12'], text: 'Please check.' }, { status: 'error', error }));
    assert.equal(nested.uncertain, true);
    assert.equal(nested.error, true);
    assert.equal(nested.apiBase, apiBase);
    assert.deepEqual(nested.sections, [{ key: 'comment', text: 'Please check.', preview: false }]);
    assert.equal(nested.output, error);
    assert.equal(messages.render(failure(call({}, { status: 'error', output: error }))), 'Could not confirm the change');
  }

  assert.equal(cardData(call({ action: 'doc_view' }, { output: 'The outcome is unknown' })).uncertain, false);
});

await test('cardData handles outputNotKept, payload deduping, cut previews, validated subjects, filters, and pagination', () => {
  assert.equal(cardData(nestedCall({ action: 'status' })).outputNotKept, true);
  assert.equal(cardData(call({ action: 'status' })).outputNotKept, false);
  assert.equal(cardData(nestedCall({ action: 'status' }, { status: 'running' })).outputNotKept, false);
  assert.equal(cardData(nestedCall({ action: 'comment_add', text: 'Ready' })).outputNotKept, false);

  const updated = cardData(
    call({ action: 'task_update', keys: ['AA-12'], description: 'Plan', appendDescription: 'Next step', comment: 'Ready' }, { output: 'Updated\nPlan' }),
  );
  assert.deepEqual(
    updated.sections.map(({ key, text }) => [key, text]),
    [
      ['comment', 'Ready'],
      ['appendDescription', 'Next step'],
    ],
  );
  assert.deepEqual(cardData(call({ action: 'subtask_done', keys: ['AA-12'], targets: ['1'], note: 'Checked output' })).sections, [
    { key: 'note', text: 'Checked output', preview: false },
  ]);
  assert.deepEqual(cardData(call({ action: 'task_create', project: 'AA', title: 'Launch', subtasks: ['Build', 'Verify'] })).sections, [
    { key: 'subtasks', text: '- Build\n- Verify', preview: false },
  ]);

  const body = `${'Full document body '.repeat(20)}END_OF_BODY`;
  const intact = cardData(call({ action: 'doc_upsert', slug: 'guide', body }, { subject: { action: 'doc_upsert', slug: 'guide', body: 'Compact preview' } }));
  assert.deepEqual(intact.sections, [{ key: 'body', text: body, preview: false }]);
  const cut = cardData(
    call({}, { args: { kind: 'cut', text: '{"action":"doc_upsert","body":"' }, subject: { action: 'doc_upsert', slug: 'guide', body: 'Compact preview' } }),
  );
  assert.deepEqual(
    { action: cut.action, targets: cut.targets, sections: cut.sections },
    {
      action: 'doc_upsert',
      targets: ['guide'],
      sections: [{ key: 'body', text: 'Compact preview', preview: true }],
    },
  );

  const coercedView = nestedCall({ action: 'task_view', keys: 'AA-12' }, { subject: { action: 'task_view', keys: ['AA-12'] } });
  assert.equal(messages.render(label(coercedView, 'describe').verb), 'Viewed AA-12');
  assert.deepEqual(cardData(coercedView).targets, ['AA-12']);
  const coercedTasks = cardData(nestedCall({ action: 'tasks', ready: 'true' }, { subject: { action: 'tasks', ready: true } }));
  assert.ok(coercedTasks.filters !== undefined);
  assert.equal(messages.render(coercedTasks.filters), 'Ready');

  const paged = cardData(call({ action: 'doc_view', doc: 'guide' }, { details: { page: { offset: 120, shownLines: 120, totalLines: 340 } } }));
  assert.ok(paged.page !== undefined);
  assert.equal(messages.render(paged.page), 'Lines 121-240 of 340');
  const truncated = cardData(call({ action: 'task_view' }, { details: { truncated: true } }));
  assert.ok(truncated.page !== undefined);
  assert.equal(messages.render(truncated.page), 'More lines available');

  const taskFilters = cardData(
    call(
      { action: 'tasks', status: 'open, progress', priority: 'high, urgent', assignee: 'Max', ready: true, archived: true, query: 'Launch' },
      { output: 'Task AA-12 [todo] First' },
    ),
  ).filters;
  assert.ok(taskFilters !== undefined);
  assert.equal(messages.render(taskFilters), 'open, progress · high, urgent priority · Assigned to Max · Ready · Include archived · Launch');
  assert.equal(
    de.render(taskFilters),
    'Offen, In Arbeit · Priorität: hoch, dringend · Zugewiesen an Max · Bereit zur Bearbeitung · Auch archivierte Einträge · Launch',
  );
  const inboxFilters = cardData(call({ action: 'inbox', unread: true, type: 'blocker, mention' }, { output: 'Inbox (1 unread)' })).filters;
  assert.ok(inboxFilters !== undefined);
  assert.equal(messages.render(inboxFilters), 'Unread · Type: blocker, mention');
  assert.equal(de.render(inboxFilters), 'Ungelesen · Typ: Benötigt Rückmeldung, Erwähnung');
});
