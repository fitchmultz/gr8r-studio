import assert from 'node:assert/strict';
import { it } from 'node:test';
import { DESKTOP, ids, PHONE } from '@earendil-works/pi-roam/v1/testing';
import { componentPage } from '@earendil-works/pi-roam/v1/testing/component';
import { waitFor } from '@testing-library/dom';
import { gr8rToolCard } from '../../roam/gr8r-card.tsx';
import { messages } from '../../roam/messages.ts';
import gr8rWeb from '../../roam/web.tsx';

for (const viewport of [PHONE, DESKTOP]) {
  await it(`folds mutation text independently of the output at ${viewport.width}px`, async () => {
    const page = await componentPage({ viewport, colorScheme: viewport.phone ? 'dark' : 'light' });
    const description = Array.from({ length: 13 }, (_, i) => `Step ${i + 1}`).join('\n');
    const Detail = gr8rToolCard.detail;
    page.render(
      <Detail
        call={{
          name: 'gr8r',
          session: ids.session('example'),
          toolCall: 'task-1',
          status: 'done',
          args: { kind: 'object', value: { action: 'task_update', keys: ['AA-12'], description, comment: 'Ready' } },
          output: `Saved ${'a'.repeat(2000)}`,
          diagnostics: [],
          images: [],
        }}
      />,
    );
    const { screen, user } = page;
    const button = (name: string) => screen.findByRole('button', { name });
    const fold = await button('Description');
    const body = document.querySelector('[data-gr8r-section="description"] code');
    const output = document.querySelector('[data-gr8r-output] code');
    assert.ok(body instanceof HTMLElement && output instanceof HTMLElement);
    assert.equal(body.innerText, description.slice(0, description.lastIndexOf('\n')));
    const copy = body.closest('section')?.querySelector('button[aria-label="Copy Description"]');
    assert.ok(copy instanceof HTMLElement);
    const section = body.closest('section');
    const header = fold.parentElement;
    assert.ok(section && header);
    assert.equal(copy.getBoundingClientRect().right, section.getBoundingClientRect().right);
    if (viewport.phone) {
      const measure = document.createElement('div');
      measure.style.height = 'var(--semantic-dimension-size-x-large)';
      document.body.append(measure);
      const target = measure.offsetHeight;
      measure.remove();
      assert.ok(target > 0);
      assert.ok(header.offsetHeight < target && copy.offsetWidth < target);
      assert.ok((await button('Show more Description')).offsetHeight >= target);
      for (const control of [fold, copy]) {
        const rect = control.getBoundingClientRect();
        const x = control === copy ? rect.right - target + 1 : rect.left + 1;
        const center = rect.top + rect.height / 2;
        for (const y of [center - target / 2 + 1, center + target / 2 - 1]) {
          assert.ok(control.contains(document.elementFromPoint(x, y)), `Missed ${control.outerHTML} at ${x}, ${y}`);
        }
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
    assert.equal(getComputedStyle(screen.getByText('AA-12')).userSelect, 'text');
    assert.ok(document.documentElement.scrollWidth <= viewport.width);
    assert.equal(getComputedStyle(output).userSelect, 'text');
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
    const call = {
      name: 'gr8r',
      session: ids.session('example'),
      toolCall: 'doc-1/c1',
      status: 'error',
      args: { kind: 'object', value: { action: 'doc_upsert', project: 'AA', slug: 'guide', body: 'Release notes' } },
      details: undefined,
    } as const;
    const badge = gr8rToolCard.failure({ ...call, output: error, images: [], diagnostics: [] });
    assert.equal(messages.render(badge), 'Could not confirm the change');
    page.render(<Nested call={{ ...call, depth: 1, error }} />);
    await screen.findByText(/Check the workspace used for this request before trying again/u);
    const original = await screen.findByText(`Workspace to check: ${apiBase}`);
    assert.ok(original.closest('[data-semantic="warning"]'));
    assert.ok(screen.getByText('Check workspace').closest('[data-semantic="warning"]'));
    assert.equal(screen.getAllByText('Error').length, 1);
    assert.ok(original.scrollWidth <= original.clientWidth);
    assert.ok(document.documentElement.scrollWidth <= viewport.width);
    const documentBody = await button('Document body');
    await user.click(documentBody);
    assert.equal(documentBody.getAttribute('aria-expanded'), 'false');
    await user.click(documentBody);
    assert.equal(documentBody.getAttribute('aria-expanded'), 'true');
    page.render(<Nested call={{ ...call, status: 'done', depth: 1, args: { kind: 'object', value: { action: 'tasks' } } }} />);
    await screen.findByText('Roam did not save the result for this step.');
  });
}

await it('follows the Roam language for an interrupted change and its controls', async () => {
  const page = await componentPage({ viewport: PHONE, language: 'de-DE', facets: [{ name: 'fitchmultz.gr8r', facet: gr8rWeb }] });
  const Detail = gr8rToolCard.detail;
  page.render(
    <Detail
      call={{
        name: 'gr8r',
        session: ids.session('example'),
        toolCall: 'doc-de',
        status: 'interrupted',
        args: { kind: 'object', value: { action: 'doc_upsert', doc: 'guide', body: 'Release notes' } },
        details: { status: 'uncertain', apiBase: 'https://original.example/api' },
        output: 'Connection lost',
        diagnostics: [],
        images: [],
      }}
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
