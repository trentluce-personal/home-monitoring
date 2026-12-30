// Run from the root with npm run test:ui.
// Browser-only fixture. No listener, account, or real secret store.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { secretsFixture } from './secrets-fixture.mjs';

function row(page, key) {
  return page.locator('.secrets-row').filter({ hasText: key });
}

test('Prod marks Forge secrets as shared with dev', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openSecrets } = await secretsFixture(t, browser, { scene: 'prod' });
  await openSecrets();

  assert.equal(await b('Sync from prod').count(), 0);
  assert.equal((await page.content()).includes('fixture-value'), false);
  const sharedRow = row(page, 'GITHUB_TOKEN');
  await sharedRow.getByText('Shared', { exact: true }).waitFor();
  await sharedRow.getByRole('button', { name: 'Edit GITHUB_TOKEN' }).click();
  const editDialog = page.getByRole('dialog');
  assert.equal(await editDialog.getByLabel('Shared with dev').isChecked(), true);
  await b('Cancel', editDialog).click();

  await b('Add secret').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Key').fill('OPENAI_API_KEY');
  await dialog.getByLabel('Value').fill('new-value');
  await dialog.getByLabel('Description').fill('new shared');
  assert.equal(await dialog.getByLabel('Shared with dev').isVisible(), true);
  await dialog.getByLabel('Shared with dev').check();
  await b('Add', dialog).click();
  await page.getByText('Secret added.').waitFor();
  assert.deepEqual(state.createBodies.at(-1), {
    environmentId: 'env-forge', key: 'OPENAI_API_KEY', value: 'new-value', description: 'new shared', shared: true,
  });
  await row(page, 'OPENAI_API_KEY').getByText('Shared', { exact: true }).waitFor();

  await page.getByRole('button', { name: /^Other/ }).click();
  await page.getByRole('heading', { name: 'Other' }).waitFor();
  await b('Add secret').click();
  const otherDialog = page.getByRole('dialog');
  assert.equal(await otherDialog.getByLabel('Shared with dev').count(), 0);
  await b('Cancel', otherDialog).click();

  await page.getByRole('button', { name: /^Forge/ }).click();
  await page.getByRole('heading', { name: 'Forge' }).waitFor();
  await b('Import').click();
  const importDialog = page.getByRole('dialog');
  await importDialog.getByText(/Shared secrets that are not included/).waitFor();
  await importDialog.getByLabel('Key').count().then(count => assert.equal(count, 0));
  const importButton = importDialog.getByRole('button', { name: 'Import', exact: true });
  assert.equal(await importButton.isDisabled(), true);
  await importDialog.getByRole('textbox').fill('GITHUB_TOKEN=new');
  assert.equal(await importButton.isDisabled(), true);
  await importDialog.getByLabel(/I understand/).check();
  assert.equal(await importButton.isDisabled(), false);
  await b('Cancel', importDialog).click();

  await b('Tokens').click();
  const tokensDialog = page.getByRole('dialog');
  await tokensDialog.getByRole('heading', { name: 'Agent tokens' }).waitFor();
  assert.equal(await tokensDialog.getByLabel('Shared with dev').count(), 0);
  await b('Close', tokensDialog).click();
});

test('Agent token scopes can be edited in place', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openSecrets } = await secretsFixture(t, browser, { scene: 'prod' });
  await openSecrets();
  await b('Tokens').click();
  const tokensDialog = page.getByRole('dialog');
  await tokensDialog.getByRole('heading', { name: 'Agent tokens' }).waitFor();

  const active = tokensDialog.locator('.secrets-token').filter({ hasText: 'Dev agent' });
  await active.getByText('read:secrets, read:backlog').waitFor();
  const revoked = tokensDialog.locator('.secrets-token').filter({ hasText: 'Old agent' });
  assert.equal(await revoked.getByRole('button', { name: 'Edit scopes for Old agent' }).count(), 0);

  await tokensDialog.getByRole('button', { name: 'Edit scopes for Dev agent' }).click();
  const editDialog = page.getByRole('dialog');
  await editDialog.getByRole('heading', { name: 'Edit scopes' }).waitFor();
  assert.equal(await editDialog.getByRole('checkbox', { name: /Read secrets/ }).isChecked(), true);
  assert.equal(await editDialog.getByRole('checkbox', { name: /Read backlog/ }).isChecked(), true);
  assert.equal(await editDialog.getByRole('checkbox', { name: /Write models/ }).isChecked(), false);

  await editDialog.getByRole('checkbox', { name: /Read secrets/ }).uncheck();
  await editDialog.getByRole('checkbox', { name: /Read backlog/ }).uncheck();
  assert.equal(await editDialog.getByRole('button', { name: 'Save', exact: true }).isDisabled(), true);

  await editDialog.getByRole('checkbox', { name: /Read secrets/ }).check();
  await editDialog.getByRole('checkbox', { name: /Write models/ }).check();
  await editDialog.getByRole('button', { name: 'Save', exact: true }).click();

  const afterDialog = page.getByRole('dialog');
  await afterDialog.getByRole('heading', { name: 'Agent tokens' }).waitFor();
  await page.getByText('Agent token scopes updated.').waitFor();
  const updated = afterDialog.locator('.secrets-token').filter({ hasText: 'Dev agent' });
  await updated.getByText('read:secrets, write:models').waitFor();
  assert.deepEqual(state.updateTokenBodies.at(-1), { id: 'tok-active', scopes: ['read:secrets', 'write:models'] });
});

test('Dev shows shared copies read-only and syncs from prod', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openSecrets } = await secretsFixture(t, browser, { scene: 'dev' });
  await openSecrets();

  assert.equal(await b('Sync from prod').isVisible(), true);
  assert.equal(await b('Import').count(), 0);
  await page.getByText(/Last synced/).waitFor();
  const managed = row(page, 'GITHUB_TOKEN');
  await managed.getByText('Shared', { exact: true }).waitFor();
  await managed.getByText('Managed in prod').waitFor();
  assert.equal(await managed.getByRole('button', { name: 'Edit GITHUB_TOKEN' }).isDisabled(), true);
  assert.equal(await managed.getByRole('button', { name: 'Delete GITHUB_TOKEN' }).isDisabled(), true);
  const local = row(page, 'LOCAL_ONLY');
  assert.equal(await local.getByRole('button', { name: 'Edit LOCAL_ONLY' }).isDisabled(), false);
  assert.equal(await local.getByRole('button', { name: 'Delete LOCAL_ONLY' }).isDisabled(), false);

  state.syncDelayMs = 250;
  state.syncConflicts = ['LOCAL_ONLY'];
  await b('Sync from prod').click();
  await page.getByText('Syncing…').waitFor();
  await page.getByText('Synced 1 secret.').waitFor();
  await page.getByText(/Replaced dev-local secret with the prod copy: LOCAL_ONLY/).waitFor();
  assert.equal(state.syncCalls, 1);
  assert.equal((await page.content()).includes('fixture-value'), false);
  const synced = row(page, 'DEEP_INFRA_API_KEY');
  await synced.getByText('Shared', { exact: true }).waitFor();
  await synced.getByText('Managed in prod').waitFor();
});
