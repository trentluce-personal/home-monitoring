// Run from the root with npm run test:ui.
// Browser-only fixture. No listener, account, host, model call or real workspace.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import { agentsFixture } from './agents-fixture.mjs';

const defaultModel = { providerID: 'deepinfra', modelID: 'deepseek-ai/DeepSeek-V4.1-Flash-1017' };
const flashModel = { providerID: 'deepinfra', modelID: 'deepseek-ai/DeepSeek-V4-Flash-0731' };

async function capture(page, name) {
  if (process.env.UI_CAPTURE !== '1') return;
  await mkdir('artifacts/ui/agents', { recursive: true });
  await page.screenshot({ path: `artifacts/ui/agents/${name}.png`, animations: 'disabled' });
}

async function ready(t, options = {}) {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const fixture = await agentsFixture(t, browser, options);
  await fixture.openAgents();
  await fixture.page.getByText('let n = 1;', { exact: true }).waitFor();
  return { browser, ...fixture };
}

test('model selector lists DeepInfra only, filters, favorites, and sends the selected model', async t => {
  const { page, state, emit } = await ready(t);
  const trigger = page.getByRole('button', { name: 'Model, current DeepSeek V4.1 Flash' });
  await trigger.waitFor();

  // The invalid session model is replaced by the configured default with a
  // friendly, non-blocking notice rather than the raw provider error.
  const fallbackNotice = page.getByRole('status').filter({ hasText: "isn't available here" });
  await fallbackNotice.waitFor();
  assert.match(await fallbackNotice.innerText(), /DeepSeek V4\.1 Flash/);
  assert.equal(await page.getByText('ProviderModelNotFoundError').count(), 0);
  await capture(page, 'model-selector-invalid-fallback');

  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Model selector' });
  await dialog.waitFor();
  const options = dialog.locator('.agent-model-option');
  assert.equal(await options.count(), 2);
  assert.equal(await dialog.getByText('GPT-6.1 Sol').count(), 0);
  assert.equal(await dialog.getByText('gpt-6.1-sol').count(), 0);
  assert.match(await dialog.locator('.agent-model-option.current').innerText(), /DeepSeek V4\.1 Flash/);
  await capture(page, 'model-selector-desktop');

  const search = dialog.getByRole('textbox', { name: 'Filter models' });
  await search.fill('4.1');
  assert.equal(await options.count(), 1);
  await search.fill('zzz');
  await dialog.getByText('No models match').waitFor();
  await search.fill('');

  const flashRow = dialog.locator('.agent-model-row').filter({ hasText: 'DeepSeek V4 Flash' });
  await flashRow.getByRole('button', { name: /Add DeepSeek V4 Flash to favorites/ }).click();
  assert.match(await options.first().innerText(), /DeepSeek V4 Flash/);
  const favorite = flashRow.getByRole('button', { name: /Remove DeepSeek V4 Flash from favorites/ });
  assert.equal(await favorite.getAttribute('aria-pressed'), 'true');

  // Keyboard: focus the search, move into the list, and choose the favorite.
  await search.focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Model, current DeepSeek V4 Flash' }).waitFor();

  const input = page.getByRole('textbox', { name: 'Message the agent' });
  await input.fill('Use the selected model');
  const prompt = page.waitForResponse(response => response.url().includes('/s1/prompt_async'));
  await page.keyboard.press('Enter');
  await prompt;
  assert.deepEqual(state.promptBodies.at(-1).model, flashModel);
  await emit('session.idle', { sessionID: 's1' });

  // Favorites persist across a full reload.
  await page.reload();
  await page.getByRole('button', { name: 'Agents' }).press('Enter');
  await page.getByText('let n = 1;', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Model, current DeepSeek V4.1 Flash' }).click();
  const reopened = page.getByRole('dialog', { name: 'Model selector' });
  await reopened.waitFor();
  assert.match(await reopened.locator('.agent-model-option').first().innerText(), /DeepSeek V4 Flash/);
  assert.equal(await reopened.locator('.agent-model-row').filter({ hasText: 'DeepSeek V4 Flash' }).getByRole('button', { name: /Remove DeepSeek V4 Flash from favorites/ }).getAttribute('aria-pressed'), 'true');

  // Escape returns focus to the trigger.
  await page.keyboard.press('Escape');
  await reopened.waitFor({ state: 'hidden' });
  assert.ok(await page.getByRole('button', { name: 'Model, current DeepSeek V4.1 Flash' }).evaluate(element => element === document.activeElement));
});

test('a ProviderModelNotFoundError falls back to the default without a raw error', async t => {
  const { page, state } = await ready(t);
  await page.getByRole('button', { name: 'Model, current DeepSeek V4.1 Flash' }).click();
  const dialog = page.getByRole('dialog', { name: 'Model selector' });
  await dialog.getByRole('button', { name: /DeepSeek V4 Flash/ }).first().click();
  await page.getByRole('button', { name: 'Model, current DeepSeek V4 Flash' }).waitFor();

  state.failPromptModel = true;
  const input = page.getByRole('textbox', { name: 'Message the agent' });
  await input.fill('Retry with the default');
  const refused = page.waitForResponse(response => response.url().includes('/s1/prompt_async') && response.status() === 400);
  await page.keyboard.press('Enter');
  await refused;

  const notice = page.getByRole('status').filter({ hasText: "That model isn't available" });
  await notice.waitFor();
  assert.match(await notice.innerText(), /DeepSeek V4\.1 Flash/);
  assert.equal(await page.getByText('ProviderModelNotFoundError').count(), 0);
  assert.equal(await page.getByRole('alert').filter({ hasText: 'ProviderModelNotFoundError' }).count(), 0);
  assert.equal(await input.inputValue(), 'Retry with the default');
  await page.getByRole('button', { name: 'Model, current DeepSeek V4.1 Flash' }).waitFor();

  const retried = page.waitForResponse(response => response.url().includes('/s1/prompt_async') && response.ok());
  await page.keyboard.press('Enter');
  await retried;
  assert.deepEqual(state.promptBodies.at(-1).model, defaultModel);
});

test('the selector shows a clear fallback state when the provider catalog fails', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, openAgents } = await agentsFixture(t, browser);
  state.failProviders = true;
  await openAgents();
  await page.getByText('let n = 1;', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Model, current DeepSeek V4.1 Flash' }).click();
  const dialog = page.getByRole('dialog', { name: 'Model selector' });
  await dialog.waitFor();
  assert.match(await dialog.getByRole('status').innerText(), /Could not load the workspace model list/);
  assert.equal(await dialog.locator('.agent-model-option').count(), 2);
  state.failProviders = false;
  await dialog.getByRole('button', { name: 'Retry' }).click();
  await dialog.getByRole('status').waitFor({ state: 'hidden' });
  assert.equal(await dialog.locator('.agent-model-option').count(), 2);
});

test('the model selector is keyboard and touch usable on mobile', async t => {
  const { page } = await ready(t, { viewport: { width: 390, height: 844 } });
  const trigger = page.getByRole('button', { name: 'Model, current DeepSeek V4.1 Flash' });
  await trigger.focus();
  await page.keyboard.press('ArrowDown');
  const dialog = page.getByRole('dialog', { name: 'Model selector' });
  await dialog.waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  const box = await dialog.boundingBox();
  assert.ok(box && box.x >= 0 && box.x + box.width <= 390);
  assert.equal(await dialog.locator('.agent-model-option').count(), 2);
  await capture(page, 'model-selector-mobile');

  const flashRow = dialog.locator('.agent-model-row').filter({ hasText: 'DeepSeek V4 Flash' });
  await flashRow.getByRole('button', { name: /Add DeepSeek V4 Flash to favorites/ }).click();
  await dialog.locator('.agent-model-row').filter({ hasText: 'DeepSeek V4 Flash' }).getByRole('button', { name: /DeepSeek V4 Flash/ }).first().click();
  await page.getByRole('button', { name: 'Model, current DeepSeek V4 Flash' }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
});
