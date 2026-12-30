// Run from the root with npm run test:ui.
// Browser-only fixture. No listener, account, or real config store.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { harnessFixture } from './harness-fixture.mjs';

async function until(predicate, timeout = 5000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error('Timed out waiting for fixture state.');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

test('Harness opens for owner, renders sections, edits an agent, and saves with replace=true', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openHarness } = await harnessFixture(t, browser);
  await openHarness();

  for (const label of ['Agents', 'Skills', 'Workflows', 'Instructions', 'Models & Providers', 'MCP Servers', 'Settings', 'Files']) {
    assert.equal(await page.getByRole('tab', { name: label, exact: true }).isVisible(), true, `${label} tab visible`);
  }

  await page.getByRole('tab', { name: 'Skills', exact: true }).click();
  await page.getByLabel('Skill name', { exact: true }).waitFor();
  await page.getByRole('tab', { name: 'Instructions', exact: true }).click();
  await page.getByLabel('Instruction body').waitFor();
  await page.getByRole('tab', { name: 'Models & Providers', exact: true }).click();
  await page.getByLabel('Model key').waitFor();
  await page.getByLabel('Provider name').waitFor();
  await page.getByRole('tab', { name: 'MCP Servers', exact: true }).click();
  await page.getByLabel('MCP name key').waitFor();
  await page.getByLabel('Header 1 name').waitFor();
  await page.getByRole('tab', { name: 'Settings', exact: true }).click();
  await page.getByLabel('Default agent').waitFor();
  await page.getByLabel('Compaction auto').waitFor();
  await page.getByRole('tab', { name: 'Agents', exact: true }).click();

  await page.locator('.harness-list-panel .harness-list-item').filter({ hasText: 'Dispatcher' }).click();
  await page.locator('.harness-list-panel').getByText('Builtin', { exact: true }).waitFor();
  const description = page.getByLabel('Agent description');
  const body = page.getByLabel('Agent body');
  await description.fill('Updated coordinator description');
  await body.fill('Updated coordinator body.');
  assert.equal(await b('Save').isDisabled(), false);
  await b('Save').click();
  await page.locator('.harness-save-state[data-state="saved"]').waitFor();
  await page.getByText('Saved.', { exact: true }).waitFor();

  assert.equal(state.putBodies.length, 1);
  assert.equal(state.putBodies[0].replace, 'true');
  const savedAgent = state.putBodies[0].body.agents.find(agent => agent.nameKey === 'dispatcher');
  assert.equal(savedAgent.description, 'Updated coordinator description');
  assert.equal(savedAgent.body, 'Updated coordinator body.');
  assert.ok(state.getConfigCalls >= 2);

  await page.locator('.harness-list-panel .harness-list-item').filter({ hasText: 'Explore' }).click();
  assert.equal(await page.getByLabel('Agent description').count(), 0);
  assert.equal(await page.getByLabel('Agent body').count(), 0);
  assert.equal(await page.getByLabel('Agent model').count(), 1);
  assert.equal(await page.getByLabel('Permission 1 tool').count(), 1);

  await page.getByRole('tab', { name: 'Workflows', exact: true }).click();
  await page.getByLabel('Workflow body').fill('# Renamed workflow\n\nNew body.\n');
  await b('Save').click();
  await until(() => state.putBodies.length === 2);
  assert.equal(state.putBodies[1].body.workflows[0].title, 'Renamed workflow');
});

test('Harness save validation error shows the API message and keeps the edit', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openHarness } = await harnessFixture(t, browser);
  await openHarness();

  await page.getByLabel('Agent description').fill('Rejected edit');
  state.failPut = true;
  state.putError = 'agents[0].permissions[0].decision must be allow, deny, or ask.';
  await b('Save').click();
  await page.getByRole('alert').filter({ hasText: state.putError }).waitFor();
  assert.equal(state.putBodies.length, 1);
  assert.equal(await page.getByLabel('Agent description').inputValue(), 'Rejected edit');
  assert.equal(await b('Save').isDisabled(), false);

  state.failPut = false;
  await b('Save').click();
  await page.locator('.harness-save-state[data-state="saved"]').waitFor();
  assert.equal(state.putBodies.length, 2);
  assert.equal(state.putBodies[1].body.agents[0].description, 'Rejected edit');
});

test('Harness Files view lists assembled files and refreshes', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openHarness } = await harnessFixture(t, browser);
  await openHarness();

  await page.getByRole('tab', { name: 'Files', exact: true }).click();
  await page.locator('.harness-list-panel .harness-list-item').filter({ hasText: 'AGENTS.md' }).waitFor();
  assert.equal(await page.locator('.harness-list-panel .harness-list-item').filter({ hasText: 'opencode.json' }).isVisible(), true);
  assert.equal(await page.locator('.harness-list-panel .harness-list-item').filter({ hasText: 'agents/dispatcher.md' }).isVisible(), true);
  assert.equal(state.assembledCalls, 1);

  await page.locator('.harness-list-panel .harness-list-item').filter({ hasText: 'opencode.json' }).click();
  await page.locator('.harness-file-content').getByText('"share": "disabled"').waitFor();
  await page.getByText('c'.repeat(64), { exact: true }).waitFor();

  state.assembledDelayMs = 100;
  await b('Refresh').click();
  await until(() => state.assembledCalls === 2);
  await page.locator('.harness-list-panel .harness-list-item').filter({ hasText: 'AGENTS.md' }).waitFor();
});

test('Harness adds and removes top-level entities with replace=true', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openHarness } = await harnessFixture(t, browser);
  await openHarness();

  await page.getByRole('tab', { name: 'Models & Providers', exact: true }).click();
  await page.getByRole('button', { name: 'New model', exact: true }).click();
  assert.equal(await b('Save').isDisabled(), true);
  await page.getByLabel('Model key').fill('deepinfra/model-b');
  await page.getByLabel('Model provider').selectOption('deepinfra');
  await page.getByLabel('Model id').fill('model-b');
  await page.getByLabel('Model display name').fill('Model B');
  assert.equal(await b('Save').isDisabled(), false);
  await b('Save').click();
  await page.locator('.harness-save-state[data-state="saved"]').waitFor();
  assert.equal(state.putBodies.length, 1);
  assert.equal(state.putBodies[0].replace, 'true');
  assert.ok(state.putBodies[0].body.models.some(model => model.modelKey === 'deepinfra/model-b' && model.displayName === 'Model B'));
  assert.ok(state.bundle.models.some(model => model.modelKey === 'deepinfra/model-b' && model.id.startsWith('generated-')));

  await page.getByRole('button', { name: 'New provider', exact: true }).click();
  assert.equal(await b('Save').isDisabled(), true);
  await page.getByLabel('Provider name').fill('new-provider');
  await page.getByLabel('Provider display name').fill('New Provider');
  await b('Save').click();
  await until(() => state.putBodies.length === 2);
  assert.equal(state.putBodies[1].replace, 'true');
  assert.ok(state.putBodies[1].body.providers.some(provider => provider.name === 'new-provider' && provider.displayName === 'New Provider'));

  await page.locator('aside[aria-label="Providers"] .harness-list-item').filter({ hasText: 'GitHub Copilot' }).click();
  await page.getByRole('button', { name: 'Delete GitHub Copilot', exact: true }).click();
  await b('Save').click();
  await until(() => state.putBodies.length === 3);
  assert.equal(state.putBodies[2].replace, 'true');
  assert.equal(state.putBodies[2].body.providers.some(provider => provider.name === 'github-copilot'), false);
  assert.equal(state.putBodies[2].body.providers.some(provider => provider.name === 'deepinfra'), true);
  assert.equal(state.putBodies[2].body.providers.some(provider => provider.name === 'new-provider'), true);
  assert.equal(state.putBodies[2].body.models.some(model => model.modelKey === 'deepinfra/model-a'), true);
  assert.equal(state.putBodies[2].body.models.some(model => model.modelKey === 'deepinfra/model-b'), true);
});

test('Harness load failure shows an access denied state', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, openHarness } = await harnessFixture(t, browser, { configStatus: 403 });
  await openHarness();
  await page.getByRole('heading', { name: 'Access denied' }).waitFor();
  await page.getByText('You do not have access to this action.').waitFor();
});
