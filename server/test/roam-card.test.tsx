import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { JsonObject } from '@earendil-works/pi-roam/v1';
import { DESKTOP, ids, PHONE } from '@earendil-works/pi-roam/v1/testing';
import { componentPage } from '@earendil-works/pi-roam/v1/testing/component';
import type { NestedCall, ToolCall } from '@earendil-works/pi-roam/v1/web/transcript';
import { waitFor } from '@testing-library/dom';
import { gr8rToolCard } from '../../roam/gr8r-card.tsx';
import gr8rWeb from '../../roam/web.tsx';

const base = { name: 'gr8r', session: ids.session('example'), status: 'done' } as const;
const makeCall = (args: JsonObject, fields: Partial<ToolCall> = {}): ToolCall => ({
  ...base,
  toolCall: 'task-1',
  args: { kind: 'object', value: args },
  output: '',
  diagnostics: [],
  images: [],
  ...fields,
});
const makeNested = (args: JsonObject, fields: Partial<NestedCall> = {}): NestedCall => ({
  ...base,
  toolCall: 'doc-1/c1',
  depth: 1,
  args: { kind: 'object', value: args },
  ...fields,
});

await it('folds, copies, and fits phone touch targets and uncertain warnings without overflow', async () => {
  const page = await componentPage({ viewport: PHONE, colorScheme: 'dark' });
  const description = Array.from({ length: 13 }, (_, i) => `Step ${i + 1}`).join('\n');
  const Detail = gr8rToolCard.detail;
  page.render(<Detail call={makeCall({ action: 'task_update', keys: ['AA-12'], description, comment: 'Ready' }, { output: `Saved ${'a'.repeat(2000)}` })} />);
  const { screen, user } = page;
  const button = (name: string) => screen.findByRole('button', { name });

  const fold = await button('Description');
  const body = document.querySelector('[data-gr8r-section="description"] code');
  const output = document.querySelector('[data-gr8r-output] code');
  assert.ok(body instanceof HTMLElement && output instanceof HTMLElement);
  assert.equal(body.innerText, description.slice(0, description.lastIndexOf('\n')));
  const section = body.closest('section');
  const copy = section?.querySelector('button[aria-label="Copy Description"]');
  const header = fold.parentElement;
  assert.ok(section && header && copy instanceof HTMLElement);
  assert.equal(copy.getBoundingClientRect().right, section.getBoundingClientRect().right);

  const measure = document.createElement('div');
  measure.style.height = 'var(--semantic-dimension-size-x-large)';
  document.body.append(measure);
  const target = measure.offsetHeight;
  measure.remove();
  assert.ok(target > 0 && header.offsetHeight < target && copy.offsetWidth < target);
  assert.ok((await button('Show more Description')).offsetHeight >= target);
  for (const control of [fold, copy]) {
    const rect = control.getBoundingClientRect();
    const x: number = control === copy ? rect.right - target + 1 : rect.left + 1;
    const center = rect.top + rect.height / 2;
    for (const y of [center - target / 2 + 1, center + target / 2 - 1]) {
      assert.ok(control.contains(document.elementFromPoint(x, y)), `Missed ${control.outerHTML} at ${x}, ${y}`);
    }
  }

  await user.click(copy);
  await waitFor(async () => assert.equal(await navigator.clipboard.readText(), description));
  await user.click(fold);
  assert.equal(fold.getAttribute('aria-expanded'), 'false');
  assert.equal(body.getClientRects().length, 0);
  assert.equal(section.offsetHeight, header.offsetHeight);
  assert.ok(output.getClientRects().length > 0);
  fold.focus();
  await user.keyboard('{Enter}');
  assert.equal(fold.getAttribute('aria-expanded'), 'true');
  await user.click(await button('Show more Description'));
  assert.equal(body.innerText, description);
  await user.click(await button('Show less Description'));
  assert.doesNotMatch(body.innerText, /Step 13/u);
  await user.click(await button('Comment'));
  assert.equal((await button('Comment')).getAttribute('aria-expanded'), 'false');
  assert.equal(getComputedStyle(output).userSelect, 'text');
  assert.ok(document.documentElement.scrollWidth <= PHONE.width);
  const scroller = output.closest('pre')?.parentElement;
  assert.ok(scroller && scroller.scrollWidth <= scroller.clientWidth);
  const collapsed = output.closest('section');
  assert.ok(collapsed);
  const height = collapsed.offsetHeight;
  await user.click(await button('Show more Result'));
  assert.ok(collapsed.offsetHeight > height);
  await user.click(await button('Show less Result'));

  const Nested = gr8rToolCard.callDetail;
  const apiBase = `https://original.example/${'a'.repeat(120)}/api`;
  const error = `doc_upsert interrupted after dispatch (operation 12); outcome is uncertain. Inspect ${apiBase}.`;
  page.render(<Nested call={makeNested({ action: 'doc_upsert', project: 'AA', slug: 'guide', body: 'Release notes' }, { status: 'error', error })} />);
  await screen.findByText(/Check the workspace used for this request before trying again/u);
  const original = await screen.findByText(`Workspace to check: ${apiBase}`);
  assert.ok(original.closest('[data-semantic="warning"]'));
  assert.ok(screen.getByText('Check workspace').closest('[data-semantic="warning"]'));
  assert.equal(screen.getAllByText('Error').length, 1);
  assert.ok(original.scrollWidth <= original.clientWidth && document.documentElement.scrollWidth <= PHONE.width);
  const documentBody = await button('Document body');
  await user.click(documentBody);
  assert.equal(documentBody.getAttribute('aria-expanded'), 'false');
  await user.click(documentBody);
  assert.equal(documentBody.getAttribute('aria-expanded'), 'true');
});

await it('renders desktop layout, running status, cut-arg preview labels, and missing nested output', async () => {
  const page = await componentPage({ viewport: DESKTOP, colorScheme: 'light' });
  const { screen } = page;
  const Detail = gr8rToolCard.detail;

  page.render(<Detail call={makeCall({ action: 'task_view', keys: ['AA-12'] }, { status: 'running' })} />);
  await screen.findByText('Running…');

  page.render(
    <Detail
      call={makeCall(
        {},
        {
          args: { kind: 'cut', text: '{"action":"doc_upsert","body":"' },
          subject: { action: 'doc_upsert', slug: 'guide', body: 'Compact preview from subject' },
          output: `Saved ${'a'.repeat(2000)}`,
        },
      )}
    />,
  );
  await screen.findByText('Compact preview from subject');
  assert.equal(screen.queryByText('Running…'), null);
  const preview = document.querySelector('[data-gr8r-section="body"]');
  assert.ok(preview instanceof HTMLElement);
  assert.equal(preview.getAttribute('data-gr8r-preview'), '');
  assert.equal(preview.getAttribute('aria-label'), 'Document body (preview)');
  const copy = await screen.findByRole('button', { name: 'Copy Document body (preview)' });
  assert.equal(copy.getBoundingClientRect().right, preview.getBoundingClientRect().right);
  assert.ok(document.documentElement.scrollWidth <= DESKTOP.width);

  const Nested = gr8rToolCard.callDetail;
  page.render(<Nested call={makeNested({ action: 'tasks' })} />);
  await screen.findByText('Roam did not save the result for this step.');
});

await it('follows the Roam language for an interrupted change and preserves fold state', async () => {
  const page = await componentPage({ viewport: PHONE, language: 'de-DE', facets: [{ name: 'fitchmultz.gr8r', facet: gr8rWeb }] });
  const Detail = gr8rToolCard.detail;
  page.render(
    <Detail
      call={makeCall(
        { action: 'doc_upsert', doc: 'guide', body: 'Release notes' },
        { status: 'interrupted', details: { status: 'uncertain', apiBase: 'https://original.example/api' }, output: 'Connection lost' },
      )}
    />,
  );
  const { screen, user } = page;
  await screen.findByText('Dokument speichern');
  await screen.findByText('Arbeitsbereich prüfen');
  await screen.findByText('Hier nachsehen: https://original.example/api');
  await screen.findByRole('button', { name: 'Dokumenttext kopieren' });
  const fold = await screen.findByRole('button', { name: 'Dokumenttext' });
  await user.click(fold);
  assert.equal(fold.getAttribute('aria-expanded'), 'false');
  page.setLanguage('en');
  await screen.findByText('Save document');
  assert.equal((await screen.findByRole('button', { name: 'Document body' })).getAttribute('aria-expanded'), 'false');
});
