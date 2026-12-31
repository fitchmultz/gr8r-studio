// roam-test: server server/test/roam-fixture.js
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { idOf } from '@earendil-works/pi-roam/v1';
import { DESKTOP, PHONE } from '@earendil-works/pi-roam/v1/testing';
import { componentPage } from '@earendil-works/pi-roam/v1/testing/component';
import { ThingPart } from '@earendil-works/pi-roam/v1/web';
import { waitFor } from '@testing-library/dom';
import { Gr8rSettingsKind } from '../../roam/settings.ts';
import gr8rWeb from '../../roam/web.tsx';
import { setGr8rFallbackUrl } from './roam-settings.node.ts';

for (const viewport of [DESKTOP, PHONE]) {
  await it(`edits native Gr8r settings and never renders a saved token at ${viewport.width}px`, async () => {
    const page = await componentPage({ as: 'owner', viewport, facets: [{ name: 'fitchmultz.gr8r', facet: gr8rWeb }] });
    const thing = (await page.things.placesIn(page.pi)).map(place => idOf(Gr8rSettingsKind, place)).find(id => id !== undefined);
    assert.ok(thing !== undefined && thing.length > 0, 'settings are seeded at Pi');
    page.render(<ThingPart part="Settings" readOnly={false} thing={thing} workspace={page.pi} />);
    const { screen, user } = page;
    const toggle = await screen.findByRole('switch', { name: 'Enable gr8r tool' });
    assert.equal(toggle.getAttribute('aria-checked'), 'true');
    await user.click(toggle);
    await waitFor(() => assert.equal(toggle.getAttribute('aria-checked'), 'false'));

    const url = screen.getByRole('textbox', { name: 'Server URL' });
    const agent = screen.getByRole('textbox', { name: 'Agent name' });
    const timeout = screen.getByRole('textbox', { name: 'Request timeout (ms)' });
    const waiting = screen.getByLabelText('API token');
    assert.ok(waiting instanceof HTMLInputElement && waiting.disabled);
    await user.type(url, 'https://gr8r.example');
    await user.type(agent, 'a helpful agent');
    await user.type(timeout, '2500');
    const input = screen.getByLabelText('API token');
    assert.ok(input instanceof HTMLInputElement);
    await user.type(input, 'original-vault-token');
    await user.clear(timeout);
    await user.type(timeout, '0');
    await screen.findByText('Enter a positive whole number of milliseconds (up to 2,147,483,647).');
    assert.equal(timeout.getAttribute('aria-invalid'), 'true');
    assert.ok(screen.getByLabelText('API token') === input, 'invalid timeout does not remount the password field');
    assert.equal(input.value, 'original-vault-token');
    assert.equal(input.disabled, false);
    const save = screen.getByRole('button', { name: 'Save settings and token' });
    assert.ok(save instanceof HTMLButtonElement && save.disabled);
    for (const invalidTimeout of ['1e3', '0x10']) {
      await user.clear(timeout);
      await user.type(timeout, invalidTimeout);
      await screen.findByText('Enter a positive whole number of milliseconds (up to 2,147,483,647).');
      assert.equal(timeout.getAttribute('aria-invalid'), 'true');
      assert.ok(save.disabled);
    }
    await user.clear(timeout);
    await user.type(timeout, '2500');
    assert.equal(timeout.getAttribute('aria-invalid'), null);
    await user.click(save);
    await screen.findByText('Configured', { exact: true });
    assert.equal(input.type, 'password');
    await waitFor(() => assert.equal(input.value, ''));
    assert.doesNotMatch(document.body.innerHTML, /original-vault-token/u);
    await user.type(input, 'replacement vault token');
    await user.click(screen.getByRole('button', { name: 'Replace token' }));
    await screen.findByText('Enter a Gr8r API token without spaces.');
    assert.equal(input.value, 'replacement vault token');
    assert.equal(screen.getAllByText('API token', { exact: true }).length, 1);
    await user.clear(input);
    await user.type(input, 'replacement-vault-token');
    await user.click(screen.getByRole('button', { name: 'Replace token' }));
    await waitFor(() => {
      assert.equal(input.disabled, false);
      assert.equal(input.value, '');
    });
    assert.doesNotMatch(document.body.innerHTML, /replacement-vault-token/u);
    await user.click(screen.getByRole('button', { name: 'Remove token' }));
    await screen.findByText('Not configured', { exact: true });

    page.render(<ThingPart part="Settings" readOnly thing={thing} workspace={page.pi} />);
    await page.loaded();
    assert.ok(screen.queryByLabelText('API token') === null);
    assert.ok(screen.queryByRole('button', { name: 'Save connection settings' }) === null);
    screen.getByText('https://gr8r.example');
    screen.getByText('a helpful agent');
    screen.getByText('2500');
    assert.ok(document.documentElement.scrollWidth <= viewport.width);
  });
}

await it('clears the draft and lets an admin remove an inactive token after the fallback server changes', async () => {
  const page = await componentPage({ as: 'owner', facets: [{ name: 'fitchmultz.gr8r', facet: gr8rWeb }] });
  const thing = (await page.things.placesIn(page.pi)).map(place => idOf(Gr8rSettingsKind, place)).find(id => id !== undefined);
  assert.ok(thing !== undefined && thing.length > 0);
  const previous = 'https://old-fallback.gr8r.example';
  const updated = 'https://new-fallback.gr8r.example';
  await setGr8rFallbackUrl(previous);
  page.render(<ThingPart part="Settings" readOnly={false} thing={thing} workspace={page.pi} />);
  const { screen, user } = page;
  await screen.findByText(`This token will only be sent to ${previous}.`);
  await user.type(screen.getByLabelText('API token'), 'original-fallback-vault-token');
  await user.click(screen.getByRole('button', { name: 'Set token' }));
  await screen.findByText('Configured', { exact: true });

  await user.type(screen.getByLabelText('API token'), 'stale-fallback-vault-token');
  await setGr8rFallbackUrl(updated);
  await screen.findByText(`This token will only be sent to ${updated}.`);
  await waitFor(() => assert.ok(screen.queryByText('Configured', { exact: true }) === null));
  screen.getByText('Saved (inactive)', { exact: true });
  const input = screen.getByLabelText('API token');
  const retry = screen.getByRole('button', { name: 'Set token' });
  assert.ok(input instanceof HTMLInputElement && !input.disabled);
  assert.equal(input.value, '');
  assert.ok(retry instanceof HTMLButtonElement && retry.disabled, 'the admin must reenter the token for the new host');
  assert.equal(page.calls.log.filter(call => call.method === 'setToken').length, 1, 'the old draft is not submitted automatically');

  await user.click(screen.getByRole('button', { name: 'Remove token' }));
  await screen.findByText('Not configured', { exact: true });
  assert.ok(screen.queryByRole('button', { name: 'Remove token' }) === null);
  screen.getByText(`This token will only be sent to ${updated}.`);

  await user.type(input, 'confirmed-fallback-vault-token');
  await user.click(retry);
  await screen.findByText('Configured', { exact: true });
  await waitFor(() => assert.equal(input.value, ''));
});
