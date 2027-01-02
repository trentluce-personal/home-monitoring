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

async function waitForTreeSize(page, expected) {
  await page.waitForFunction(expected => {
    const element = document.querySelector('[aria-label="Resize tree"]');
    return Boolean(element) && Number(element.getAttribute('aria-valuenow')) === expected;
  }, expected);
}

test('Harness opens for owner, renders folder tree, edits an agent, and saves with replace=true', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openHarness } = await harnessFixture(t, browser);
  await openHarness();

  const tree = page.locator('.harness-tree');
  await tree.waitFor();
  for (const label of ['agents/', 'skills/', 'workflows/', 'models/', 'providers/', 'mcp/']) {
    assert.equal(await tree.locator('.harness-tree-label').filter({ hasText: label }).isVisible(), true, `${label} folder visible`);
  }
  for (const leaf of ['AGENTS.md', 'settings', 'Files']) {
    assert.equal(await tree.locator('.harness-tree-leaf').filter({ hasText: leaf }).isVisible(), true, `${leaf} leaf visible`);
  }

  await tree.locator('.harness-tree-label').filter({ hasText: 'agents/' }).click();
  await page.getByLabel('Agent description').waitFor();
  assert.equal(await page.locator('aside.harness-list-panel').count(), 0);
  assert.equal(await tree.getByRole('button', { name: 'New agent', exact: true }).isVisible(), true);

  await tree.locator('.harness-tree-child').filter({ hasText: 'dispatcher' }).click();
  await page.getByLabel('Agent description').waitFor();
  await page.getByLabel('Agent body').waitFor();
  assert.equal(await tree.locator('.harness-tree-child').filter({ hasText: 'dispatcher' }).getAttribute('aria-current'), 'true');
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

  await tree.locator('.harness-tree-child').filter({ hasText: 'explore' }).click();
  assert.equal(await page.getByLabel('Agent description').count(), 0);
  assert.equal(await page.getByLabel('Agent body').count(), 0);
  assert.equal(await page.getByLabel('Agent model').count(), 1);
  assert.equal(await page.getByLabel('Permission 1 tool').count(), 1);
  assert.equal(await tree.locator('.harness-tree-child').filter({ hasText: 'explore' }).locator('.harness-tree-badge').textContent(), 'Builtin');

  await tree.locator('.harness-tree-child').filter({ hasText: 'feature-dispatch' }).click();
  await page.getByLabel('Skill name', { exact: true }).waitFor();
  await page.getByLabel('Skill body').waitFor();
  await tree.locator('.harness-tree-child').filter({ hasText: 'feature-delivery' }).click();
  await page.getByLabel('Workflow body').fill('# Renamed workflow\n\nNew body.\n');
  await b('Save').click();
  await until(() => state.putBodies.length === 2);
  assert.equal(state.putBodies[1].replace, 'true');
  assert.equal(state.putBodies[1].body.workflows[0].title, 'Renamed workflow');
});

test('Harness folder tree expands, collapses, and opens leaves', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, openHarness } = await harnessFixture(t, browser);
  await openHarness();
  const tree = page.locator('.harness-tree');

  const collapseAgents = tree.getByRole('button', { name: 'Collapse agents', exact: true });
  assert.equal(await collapseAgents.getAttribute('aria-expanded'), 'true');
  assert.equal(await tree.locator('.harness-tree-child').filter({ hasText: 'dispatcher' }).isVisible(), true);
  await collapseAgents.click();
  const expandAgents = tree.getByRole('button', { name: 'Expand agents', exact: true });
  assert.equal(await expandAgents.getAttribute('aria-expanded'), 'false');
  assert.equal(await tree.locator('.harness-tree-child').filter({ hasText: 'dispatcher' }).count(), 0);
  await expandAgents.click();
  assert.equal(await tree.getByRole('button', { name: 'Collapse agents', exact: true }).getAttribute('aria-expanded'), 'true');
  assert.equal(await tree.locator('.harness-tree-child').filter({ hasText: 'dispatcher' }).isVisible(), true);

  await tree.locator('.harness-tree-child').filter({ hasText: 'dispatcher' }).click();
  await page.getByLabel('Agent body').waitFor();
  await tree.getByRole('button', { name: 'Collapse agents', exact: true }).click();
  assert.equal(await page.getByLabel('Agent body').isVisible(), true);
  assert.equal(await tree.locator('.harness-tree-child').filter({ hasText: 'dispatcher' }).count(), 0);
  await tree.getByRole('button', { name: 'Expand agents', exact: true }).click();

  await tree.locator('.harness-tree-label').filter({ hasText: 'agents/' }).click();
  await page.getByLabel('Agent body').waitFor();
  assert.equal(await page.locator('aside.harness-list-panel').count(), 0);
  assert.equal(await tree.getByRole('button', { name: 'New agent', exact: true }).isVisible(), true);
  assert.equal(await tree.locator('.harness-tree-label').filter({ hasText: 'agents/' }).getAttribute('aria-current'), 'true');

  await tree.locator('.harness-tree-leaf').filter({ hasText: 'AGENTS.md' }).click();
  await page.getByLabel('Instruction body').waitFor();
  assert.equal(await tree.locator('.harness-tree-leaf').filter({ hasText: 'AGENTS.md' }).getAttribute('aria-current'), 'true');
  await tree.locator('.harness-tree-leaf').filter({ hasText: 'settings' }).click();
  await page.getByLabel('Default agent').waitFor();
  await page.getByLabel('Compaction auto').waitFor();
  await tree.locator('.harness-tree-label').filter({ hasText: 'mcp/' }).click();
  await page.getByLabel('MCP name key').waitFor();
  await page.getByLabel('Header 1 name').waitFor();
  assert.equal(await page.locator('aside.harness-list-panel').count(), 0);
  await tree.locator('.harness-tree-child').filter({ hasText: 'forge' }).click();
  await page.getByLabel('Header 1 name').waitFor();
  await tree.locator('.harness-tree-leaf').filter({ hasText: 'Files' }).click();
  await page.locator('aside[aria-label="Assembled files"]').waitFor();
  await page.locator('.harness-list-panel .harness-list-item').filter({ hasText: 'AGENTS.md' }).waitFor();
});

test('Harness folder headers open item editors and sidebar plus buttons create drafts', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, openHarness } = await harnessFixture(t, browser);
  await openHarness();
  const tree = page.locator('.harness-tree');

  assert.equal(await page.locator('aside.harness-list-panel').count(), 0);
  await tree.locator('.harness-tree-label').filter({ hasText: 'skills/' }).click();
  await page.getByLabel('Skill name', { exact: true }).waitFor();
  assert.equal(await page.locator('aside.harness-list-panel').count(), 0);
  await tree.locator('.harness-tree-label').filter({ hasText: 'workflows/' }).click();
  await page.getByLabel('Workflow body').waitFor();
  assert.equal(await page.locator('aside.harness-list-panel').count(), 0);
  await tree.locator('.harness-tree-label').filter({ hasText: 'models/' }).click();
  await page.getByLabel('Model key').waitFor();
  assert.equal(await page.locator('aside.harness-list-panel').count(), 0);
  await tree.locator('.harness-tree-label').filter({ hasText: 'providers/' }).click();
  await page.getByLabel('Provider name').waitFor();
  assert.equal(await page.locator('aside.harness-list-panel').count(), 0);
  await tree.locator('.harness-tree-label').filter({ hasText: 'mcp/' }).click();
  await page.getByLabel('MCP name key').waitFor();
  assert.equal(await page.locator('aside.harness-list-panel').count(), 0);

  await tree.getByRole('button', { name: 'Collapse agents', exact: true }).click();
  await tree.getByRole('button', { name: 'New agent', exact: true }).click();
  assert.equal(await tree.getByRole('button', { name: 'Collapse agents', exact: true }).getAttribute('aria-expanded'), 'true');
  assert.equal(await page.getByLabel('Agent name key').inputValue(), '');
  await page.getByRole('button', { name: 'Delete agent', exact: true }).waitFor();

  await tree.getByRole('button', { name: 'New skill', exact: true }).click();
  assert.equal(await page.getByLabel('Skill name key').inputValue(), '');
  await tree.getByRole('button', { name: 'New workflow', exact: true }).click();
  assert.equal(await page.getByLabel('Workflow name key').inputValue(), '');
  await tree.getByRole('button', { name: 'New model', exact: true }).click();
  assert.equal(await page.getByLabel('Model key').inputValue(), '');
  await tree.getByRole('button', { name: 'New provider', exact: true }).click();
  assert.equal(await page.getByLabel('Provider name').inputValue(), '');
  await tree.getByRole('button', { name: 'New MCP server', exact: true }).click();
  assert.equal(await page.getByLabel('MCP name key').inputValue(), '');

  await tree.locator('.harness-tree-leaf').filter({ hasText: 'AGENTS.md' }).click();
  await page.getByLabel('Instruction body').waitFor();
  assert.equal(await page.getByLabel('Instruction name key').inputValue(), 'AGENTS');
  await tree.getByRole('button', { name: 'New instruction', exact: true }).click();
  assert.equal(await page.getByLabel('Instruction name key').inputValue(), '');
  await page.getByRole('button', { name: 'Delete instruction', exact: true }).waitFor();

  await tree.locator('.harness-tree-child').filter({ hasText: 'dispatcher' }).click();
  await page.getByRole('button', { name: 'Delete Dispatcher', exact: true }).click();
  assert.equal(await tree.locator('.harness-tree-child').filter({ hasText: 'dispatcher' }).count(), 0);
});

test('Harness empty folder shows an empty state and plus opens a draft editor', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, openHarness } = await harnessFixture(t, browser, { emptySections: ['agents', 'skills'] });
  await openHarness();
  const tree = page.locator('.harness-tree');

  await page.getByText('No agents.', { exact: true }).waitFor();
  assert.equal(await page.locator('aside.harness-list-panel').count(), 0);
  await tree.locator('.harness-tree-label').filter({ hasText: 'skills/' }).click();
  await page.getByText('No skills.', { exact: true }).waitFor();
  assert.equal(await tree.locator('.harness-tree-label').filter({ hasText: 'skills/' }).getAttribute('aria-current'), 'true');
  await tree.getByRole('button', { name: 'New agent', exact: true }).click();
  await page.getByLabel('Agent name key').waitFor();
  assert.equal(await page.getByLabel('Agent name key').inputValue(), '');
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

  await page.locator('.harness-tree').locator('.harness-tree-leaf').filter({ hasText: 'Files' }).click();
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
  const tree = page.locator('.harness-tree');

  await tree.locator('.harness-tree-label').filter({ hasText: 'models/' }).click();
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

  await tree.locator('.harness-tree-label').filter({ hasText: 'providers/' }).click();
  await page.getByRole('button', { name: 'New provider', exact: true }).click();
  assert.equal(await b('Save').isDisabled(), true);
  await page.getByLabel('Provider name').fill('new-provider');
  await page.getByLabel('Provider display name').fill('New Provider');
  await b('Save').click();
  await until(() => state.putBodies.length === 2);
  assert.equal(state.putBodies[1].replace, 'true');
  assert.ok(state.putBodies[1].body.providers.some(provider => provider.name === 'new-provider' && provider.displayName === 'New Provider'));

  await tree.locator('.harness-tree-child').filter({ hasText: 'github-copilot' }).click();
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

test('Harness model pickers offer the provider catalog and add Model and Provider nodes', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openHarness } = await harnessFixture(t, browser);
  await openHarness();
  assert.ok(state.providerModelsCalls >= 1);
  const tree = page.locator('.harness-tree');

  const flashKey = 'deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1017';
  const qwenKey = 'deepinfra/Qwen/Qwen3-235B-A22B-Instruct-2507';
  const openaiKey = 'openai/gpt-5';
  const copilotKey = 'github-copilot/gpt-6.1-sol';

  await tree.locator('.harness-tree-leaf').filter({ hasText: 'settings' }).click();
  await page.locator(`#harness-default-model option[value="${flashKey}"]`).waitFor({ state: 'attached' });
  assert.equal(await page.locator('#harness-default-model option[value="deepinfra/model-a"]').count(), 1);
  assert.equal(await page.locator(`#harness-default-model option[value="${qwenKey}"]`).count(), 1);
  assert.equal(await page.locator(`#harness-default-model option[value="${openaiKey}"]`).count(), 1);
  assert.equal(await page.locator(`#harness-default-model option[value="${copilotKey}"]`).count(), 0);

  await page.getByLabel('Default model').selectOption(openaiKey);
  await b('Save').click();
  await page.locator('.harness-save-state[data-state="saved"]').waitFor();
  assert.equal(state.putBodies.length, 1);
  assert.equal(state.putBodies[0].replace, 'true');
  assert.equal(state.putBodies[0].body.settings.defaultModelKey, openaiKey);
  const openaiModel = state.putBodies[0].body.models.find(model => model.modelKey === openaiKey);
  assert.deepEqual(
    { provider: openaiModel.provider, modelId: openaiModel.modelId, displayName: openaiModel.displayName },
    { provider: 'openai', modelId: 'gpt-5', displayName: 'GPT-5' },
  );
  assert.equal(state.putBodies[0].body.providers.filter(provider => provider.name === 'openai').length, 1);
  assert.equal(state.putBodies[0].body.providers.find(provider => provider.name === 'openai').displayName, 'OpenAI');

  await tree.locator('.harness-tree-child').filter({ hasText: 'dispatcher' }).click();
  await page.locator(`#harness-agent-model option[value="${flashKey}"]`).waitFor({ state: 'attached' });
  assert.equal(await page.locator('#harness-agent-model option[value=""]').textContent(), 'Default');
  assert.equal(await page.locator(`#harness-agent-model option[value="${copilotKey}"]`).count(), 0);
  await page.getByLabel('Agent model').selectOption(qwenKey);
  await b('Save').click();
  await until(() => state.putBodies.length === 2);
  assert.equal(state.putBodies[1].body.agents.find(agent => agent.nameKey === 'dispatcher').modelKey, qwenKey);
  const qwenModel = state.putBodies[1].body.models.find(model => model.modelKey === qwenKey);
  assert.deepEqual(
    { provider: qwenModel.provider, modelId: qwenModel.modelId, displayName: qwenModel.displayName },
    { provider: 'deepinfra', modelId: 'Qwen/Qwen3-235B-A22B-Instruct-2507', displayName: 'Qwen3 235B A22B Instruct 2507' },
  );
  assert.equal(state.putBodies[1].body.providers.filter(provider => provider.name === 'deepinfra').length, 1);

  await tree.locator('.harness-tree-label').filter({ hasText: 'models/' }).click();
  await page.getByRole('button', { name: 'New model', exact: true }).click();
  await page.getByLabel('Catalog model').selectOption(flashKey);
  assert.equal(await page.getByLabel('Model key').inputValue(), flashKey);
  assert.equal(await page.getByLabel('Model provider').inputValue(), 'deepinfra');
  assert.equal(await page.getByLabel('Model id').inputValue(), 'deepseek-ai/DeepSeek-V4.1-Flash-1017');
  assert.equal(await page.getByLabel('Model display name').inputValue(), 'DeepSeek V4.1 Flash');
  await b('Save').click();
  await until(() => state.putBodies.length === 3);
  assert.equal(state.putBodies[2].replace, 'true');
  assert.ok(state.putBodies[2].body.models.some(model =>
    model.modelKey === flashKey
    && model.provider === 'deepinfra'
    && model.modelId === 'deepseek-ai/DeepSeek-V4.1-Flash-1017'
    && model.displayName === 'DeepSeek V4.1 Flash'));
  assert.equal(state.putBodies[2].body.providers.filter(provider => provider.name === 'deepinfra').length, 1);

  await page.getByRole('button', { name: 'New model', exact: true }).click();
  await page.getByLabel('Model key').fill('deepinfra/manual-model');
  await page.getByLabel('Model provider').selectOption('deepinfra');
  await page.getByLabel('Model id').fill('manual-model');
  await page.getByLabel('Model display name').fill('Manual Model');
  await b('Save').click();
  await until(() => state.putBodies.length === 4);
  assert.ok(state.putBodies[3].body.models.some(model =>
    model.modelKey === 'deepinfra/manual-model' && model.displayName === 'Manual Model'));
});

test('Harness load failure shows an access denied state', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, openHarness } = await harnessFixture(t, browser, { configStatus: 403 });
  await openHarness();
  await page.getByRole('heading', { name: 'Access denied' }).waitFor();
  await page.getByText('You do not have access to this action.').waitFor();
});

test('Harness tree sidebar resizes, resets, and persists on desktop', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, openHarness } = await harnessFixture(t, browser);
  await openHarness();

  const tree = page.locator('.harness-tree');
  const pane = page.locator('.harness-tree-pane');
  await tree.waitFor();
  await pane.waitFor();
  const handle = page.getByRole('separator', { name: 'Resize tree', exact: true });
  await handle.waitFor();
  assert.equal(await handle.getAttribute('aria-orientation'), 'vertical');
  assert.equal(await handle.getAttribute('aria-valuemin'), '200');
  assert.equal(await handle.getAttribute('aria-valuemax'), '480');
  assert.equal(Number(await handle.getAttribute('aria-valuenow')), 278);

  const computedWidth = locator => locator.evaluate(el => parseFloat(getComputedStyle(el).width));
  assert.ok(Math.abs(await computedWidth(pane) - 278) <= 1, 'tree pane starts at 278px');
  assert.ok(Math.abs(await computedWidth(tree) - 278) <= 1, 'tree nav starts at 278px');

  const box = await handle.boundingBox();
  assert.ok(box);
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 60, startY);
  await page.mouse.up();
  await page.waitForFunction(() => Number(document.querySelector('[aria-label="Resize tree"]')?.getAttribute('aria-valuenow')) > 278);
  const dragged = Number(await handle.getAttribute('aria-valuenow'));
  assert.ok(dragged > 278, `drag widened the tree to ${dragged}px`);
  await page.waitForFunction(expected => {
    const element = document.querySelector('.harness-tree-pane');
    return Boolean(element) && Math.abs(parseFloat(getComputedStyle(element).width) - expected) <= 1;
  }, dragged);

  await handle.focus();
  await page.keyboard.press('ArrowRight');
  const resized = dragged + 20;
  await waitForTreeSize(page, resized);
  assert.ok(Math.abs(await computedWidth(tree) - resized) <= 1, 'keyboard resize updates tree width');

  await handle.dblclick();
  await waitForTreeSize(page, 278);
  assert.ok(Math.abs(await computedWidth(pane) - 278) <= 1, 'double-click resets to 278px');

  await handle.focus();
  await page.keyboard.press('ArrowRight');
  await waitForTreeSize(page, 298);
  assert.equal(await page.evaluate(() => localStorage.getItem('home-monitoring-panel-harness-tree-size')), '298');

  await openHarness();
  const reloaded = page.getByRole('separator', { name: 'Resize tree', exact: true });
  await reloaded.waitFor();
  assert.equal(Number(await reloaded.getAttribute('aria-valuenow')), 298);
  await page.waitForFunction(() => {
    const element = document.querySelector('.harness-tree-pane');
    return Boolean(element) && Math.abs(parseFloat(getComputedStyle(element).width) - 298) <= 1;
  });
});

test('Harness tree sidebar is full width without a resize handle on mobile', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, openHarness } = await harnessFixture(t, browser, { viewport: { width: 390, height: 844 } });
  await openHarness();

  const tree = page.locator('.harness-tree');
  const pane = page.locator('.harness-tree-pane');
  await tree.waitFor();
  assert.equal(await page.getByRole('separator', { name: 'Resize tree', exact: true }).count(), 0);
  const paneWidth = await pane.evaluate(el => parseFloat(getComputedStyle(el).width));
  const treeWidth = await tree.evaluate(el => parseFloat(getComputedStyle(el).width));
  assert.ok(paneWidth >= 389, `tree pane fills mobile width (${paneWidth})`);
  assert.ok(treeWidth >= 389, `tree fills mobile width (${treeWidth})`);
});

test('Harness Body editors render as taller code blocks', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, openHarness } = await harnessFixture(t, browser);
  await openHarness();
  const tree = page.locator('.harness-tree');

  const assertBody = async (id, rows) => {
    const textarea = page.locator(`#${id}`);
    await textarea.waitFor();
    const classes = (await textarea.getAttribute('class') ?? '').split(/\s+/);
    assert.ok(classes.includes('harness-codeblock'), `${id} has harness-codeblock class`);
    assert.ok(classes.includes('harness-code'), `${id} keeps harness-code class`);
    assert.equal(await textarea.getAttribute('rows'), String(rows), `${id} rows`);
    const style = await textarea.evaluate(el => {
      const computed = getComputedStyle(el);
      return {
        fontSize: computed.fontSize,
        lineHeight: computed.lineHeight,
        borderRadius: computed.borderRadius,
        paddingTop: computed.paddingTop,
        fontFamily: computed.fontFamily,
      };
    });
    assert.equal(style.fontSize, '11px');
    assert.equal(style.lineHeight, '17.6px');
    assert.equal(style.borderRadius, '8px');
    assert.equal(style.paddingTop, '12px');
    assert.match(style.fontFamily, /monospace/);
  };

  await tree.locator('.harness-tree-child').filter({ hasText: 'dispatcher' }).click();
  await assertBody('harness-agent-body', 40);
  assert.equal(await page.locator('#harness-agent-description').getAttribute('rows'), '2');

  await tree.locator('.harness-tree-child').filter({ hasText: 'feature-dispatch' }).click();
  await assertBody('harness-skill-body', 40);
  assert.equal(await page.locator('#harness-skill-description').getAttribute('rows'), '2');

  await tree.locator('.harness-tree-child').filter({ hasText: 'feature-delivery' }).click();
  await assertBody('harness-workflow-body', 64);

  await tree.locator('.harness-tree-leaf').filter({ hasText: 'AGENTS.md' }).click();
  await assertBody('harness-instruction-body', 72);

  assert.equal(await page.locator('textarea.harness-codeblock').count(), 1, 'only Body editors get the code-block class');
});

test('Harness Body editors show line numbers and toggle markdown preview', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, openHarness } = await harnessFixture(t, browser);
  await openHarness();
  const tree = page.locator('.harness-tree');
  const field = page.locator('.harness-body-field');

  const assertDefaultEditor = async (id, lineCount) => {
    await field.locator(`#${id}`).waitFor();
    const gutter = field.locator('.harness-line-gutter');
    assert.equal(await gutter.getAttribute('aria-hidden'), 'true', `${id} gutter is aria-hidden`);
    assert.equal(await field.getByRole('button', { name: 'Text Editor', exact: true }).getAttribute('aria-pressed'), 'true', `${id} defaults to Text Editor`);
    assert.equal(await field.getByRole('button', { name: 'Preview', exact: true }).getAttribute('aria-pressed'), 'false', `${id} starts with Preview unpressed`);
    assert.equal(await field.getByRole('group', { name: 'Body mode' }).count(), 1, `${id} toggle group is named`);
    assert.deepEqual(await field.getByRole('group', { name: 'Body mode' }).getByRole('button').allTextContents(), ['Preview', 'Text Editor'], `${id} toggle order is Preview then Text Editor`);
    assert.equal(await gutter.locator('span').count(), lineCount, `${id} gutter line count`);
    assert.equal(await gutter.locator('span').last().textContent(), String(lineCount), `${id} last line number`);
  };

  await tree.locator('.harness-tree-child').filter({ hasText: 'dispatcher' }).click();
  await assertDefaultEditor('harness-agent-body', 1);
  const gutter = field.locator('.harness-line-gutter');
  assert.equal(await gutter.locator('span').first().textContent(), '1');

  const body = page.getByLabel('Agent body');
  const styles = await body.evaluate(el => {
    const computed = getComputedStyle(el);
    return { whiteSpace: computed.whiteSpace, tabSize: computed.tabSize, overflowX: computed.overflowX };
  });
  assert.equal(styles.whiteSpace, 'pre');
  assert.equal(styles.tabSize, '2');
  assert.equal(styles.overflowX, 'auto');

  await body.fill('# Heading\n\nSome **bold** text.');
  assert.equal(await gutter.locator('span').count(), 3, 'gutter grows when lines are added');
  assert.equal(await gutter.locator('span').last().textContent(), '3');

  await field.getByRole('button', { name: 'Preview', exact: true }).click();
  assert.equal(await field.getByRole('button', { name: 'Preview', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#harness-agent-body').count(), 0, 'textarea is hidden in Preview');
  const preview = field.locator('.harness-markdown');
  await preview.waitFor();
  assert.equal(await preview.locator('h1').textContent(), 'Heading');
  assert.equal(await preview.locator('strong').textContent(), 'bold');

  await field.getByRole('button', { name: 'Text Editor', exact: true }).click();
  assert.equal(await field.getByRole('button', { name: 'Text Editor', exact: true }).getAttribute('aria-pressed'), 'true');
  await page.getByLabel('Agent body').waitFor();
  assert.equal(await page.getByLabel('Agent body').inputValue(), '# Heading\n\nSome **bold** text.');
  assert.equal(await field.locator('.harness-line-gutter span').count(), 3, 'gutter restored after toggling back');

  await tree.locator('.harness-tree-child').filter({ hasText: 'feature-dispatch' }).click();
  await assertDefaultEditor('harness-skill-body', 1);

  await tree.locator('.harness-tree-child').filter({ hasText: 'feature-delivery' }).click();
  await assertDefaultEditor('harness-workflow-body', 4);

  await tree.locator('.harness-tree-leaf').filter({ hasText: 'AGENTS.md' }).click();
  await assertDefaultEditor('harness-instruction-body', 4);
});
