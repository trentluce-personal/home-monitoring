// Run from the root with npm run test:ui.
// Browser-only fixture. Exercises the shared side-panel model without a server.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { agentsFixture } from './agents-fixture.mjs';

const desktop = { width: 1280, height: 900 };
const mobile = { width: 390, height: 844 };

function separator(page, name) {
  return page.getByRole('separator', { name, exact: true });
}

async function waitForSize(page, name, expected) {
  await page.waitForFunction(({ name, expected }) => {
    const element = [...document.querySelectorAll('[role="separator"]')]
      .find(candidate => candidate.getAttribute('aria-label') === name);
    return Boolean(element) && Number(element.getAttribute('aria-valuenow')) === expected;
  }, { name, expected });
}

async function navigate(page, name) {
  const menu = page.getByRole('button', { name: 'Open navigation', exact: true });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole('button', { name, exact: true }).click();
}

test('Global navigation resizes, resets, and persists with keyboard controls', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, b, openAgents } = await agentsFixture(t, browser, { viewport: desktop });
  await openAgents();

  const nav = page.getByRole('complementary', { name: 'Workspace navigation' });
  await nav.waitFor();
  const handle = separator(page, 'Resize navigation');
  await handle.waitFor();
  assert.equal(await handle.getAttribute('aria-orientation'), 'vertical');
  await handle.focus();
  await page.keyboard.press('End');
  await waitForSize(page, 'Resize navigation', 420);
  await page.keyboard.press('ArrowLeft');
  await waitForSize(page, 'Resize navigation', 400);
  await handle.dblclick();
  await waitForSize(page, 'Resize navigation', 272);

  await handle.focus();
  await page.keyboard.press('End');
  await waitForSize(page, 'Resize navigation', 420);
  await openAgents();
  await separator(page, 'Resize navigation').waitFor();
  assert.equal(Number(await separator(page, 'Resize navigation').getAttribute('aria-valuenow')), 420);

  await b('Collapse navigation').click();
  await page.waitForFunction(() => document.querySelector('.app-shell')?.classList.contains('navigation-collapsed'));
  await openAgents();
  await page.waitForFunction(() => document.querySelector('.app-shell')?.classList.contains('navigation-collapsed'));
  await b('Expand navigation').click();
  await page.waitForFunction(() => !document.querySelector('.app-shell')?.classList.contains('navigation-collapsed'));
});

test('Agents side panels collapse, resize, maximize, and persist on desktop', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, b, openAgents } = await agentsFixture(t, browser, { viewport: desktop });
  await openAgents();

  const list = page.getByRole('complementary', { name: 'Chats', exact: true });
  await list.waitFor();
  const listHandle = separator(page, 'Resize chat list');
  await listHandle.waitFor();
  assert.equal(await listHandle.getAttribute('aria-orientation'), 'vertical');
  assert.equal(await listHandle.getAttribute('aria-valuemin'), '200');
  assert.equal(await listHandle.getAttribute('aria-valuemax'), '420');

  await listHandle.focus();
  await page.keyboard.press('End');
  await waitForSize(page, 'Resize chat list', 420);
  await page.keyboard.press('Home');
  await waitForSize(page, 'Resize chat list', 200);
  await page.keyboard.press('ArrowRight');
  await waitForSize(page, 'Resize chat list', 220);

  const handleBox = await listHandle.boundingBox();
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(handleBox.x + handleBox.width / 2 + 60, handleBox.y + handleBox.height / 2);
  await page.mouse.up();
  await page.waitForFunction(() => Number(document.querySelector('[aria-label="Resize chat list"]')?.getAttribute('aria-valuenow')) > 220);

  await listHandle.dblclick();
  await waitForSize(page, 'Resize chat list', 264);

  await listHandle.focus();
  await page.keyboard.press('End');
  await waitForSize(page, 'Resize chat list', 420);
  await openAgents();
  await separator(page, 'Resize chat list').waitFor();
  assert.equal(Number(await separator(page, 'Resize chat list').getAttribute('aria-valuenow')), 420);

  await b('Hide chat list').click();
  await list.waitFor({ state: 'hidden' });
  await openAgents();
  await b('Show chat list').waitFor();
  await list.waitFor({ state: 'hidden' });
  await b('Show chat list').click();
  await list.waitFor();
  await openAgents();
  await b('Hide chat list').waitFor();
  await list.waitFor();

  const preview = page.locator('.agent-preview-panel');
  await preview.waitFor();
  await b('Hide preview').click();
  await preview.waitFor({ state: 'hidden' });
  await openAgents();
  await b('Preview').waitFor();
  await preview.waitFor({ state: 'hidden' });
  await b('Preview').click();
  await preview.waitFor();
  const previewHandle = separator(page, 'Resize preview');
  await previewHandle.waitFor();
  assert.equal(await previewHandle.getAttribute('aria-orientation'), 'vertical');
  const previewSize = Number(await previewHandle.getAttribute('aria-valuenow'));
  await previewHandle.focus();
  await page.keyboard.press('ArrowLeft');
  await waitForSize(page, 'Resize preview', previewSize + 20);

  await b('Maximize preview').click();
  assert.match(await preview.getAttribute('class'), /maximized/);
  await b('Restore preview').click();
  assert.doesNotMatch(await preview.getAttribute('class'), /maximized/);

  await b('Task details').click();
  const drawer = page.getByRole('region', { name: 'Task context' });
  await drawer.waitFor();
  const taskHandle = separator(page, 'Resize task details');
  await taskHandle.waitFor();
  assert.equal(await taskHandle.getAttribute('aria-orientation'), 'horizontal');
  const taskSize = Number(await taskHandle.getAttribute('aria-valuenow'));
  await taskHandle.focus();
  await page.keyboard.press('ArrowDown');
  await waitForSize(page, 'Resize task details', taskSize + 20);
  await b('Maximize task details').click();
  assert.match(await drawer.getAttribute('class'), /maximized/);
  await b('Restore task details').click();
  await b('Close task details').click();
  await drawer.waitFor({ state: 'hidden' });

  await b('Task details').click();
  await drawer.waitFor();
  await openAgents();
  await page.getByRole('region', { name: 'Task context' }).waitFor();
});

test('Agents panels become overlay drawers without resize handles on mobile', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, b, openAgents } = await agentsFixture(t, browser, { viewport: mobile });
  await openAgents();

  const list = page.getByRole('complementary', { name: 'Chats', exact: true });
  await list.waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('separator', { name: 'Resize chat list', exact: true }).count(), 0);
  await b('Show chat list').click();
  await list.waitFor();
  const listBox = await list.boundingBox();
  assert.ok(listBox && listBox.width <= mobile.width * 0.86 + 1, 'the chat list is an overlay drawer');
  await b('Hide chat list').click();
  await list.waitFor({ state: 'hidden' });

  const preview = page.locator('.agent-preview-panel');
  await preview.waitFor({ state: 'hidden' });
  await b('Preview').click();
  await preview.waitFor();
  assert.equal(await page.getByRole('separator', { name: 'Resize preview', exact: true }).count(), 0);
  await b('Hide preview').click();
  await preview.waitFor({ state: 'hidden' });

  await b('Task details').click();
  const drawer = page.getByRole('region', { name: 'Task context' });
  await drawer.waitFor();
  assert.equal(await page.getByRole('separator', { name: 'Resize task details', exact: true }).count(), 0);
  const drawerBox = await drawer.boundingBox();
  assert.ok(drawerBox && drawerBox.width >= mobile.width - 1, 'task details fills the mobile drawer');
  await b('Close task details').click();
  await drawer.waitFor({ state: 'hidden' });
});

test('Sessions ledger list collapses, resizes, persists, and overlays on mobile', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, b, openAgents } = await agentsFixture(t, browser, { viewport: desktop });
  await openAgents();
  await navigate(page, 'Sessions');

  const list = page.getByRole('region', { name: 'Sessions' });
  await list.waitFor();
  const handle = separator(page, 'Resize sessions list');
  await handle.waitFor();
  assert.equal(await handle.getAttribute('aria-orientation'), 'vertical');
  await handle.focus();
  await page.keyboard.press('End');
  await waitForSize(page, 'Resize sessions list', 520);
  await page.keyboard.press('ArrowLeft');
  await waitForSize(page, 'Resize sessions list', 500);

  await b('Hide sessions list').click();
  await list.waitFor({ state: 'hidden' });
  await openAgents();
  await navigate(page, 'Sessions');
  await b('Show sessions list').waitFor();
  await list.waitFor({ state: 'hidden' });
  await b('Show sessions list').click();
  await list.waitFor();
  assert.equal(Number(await separator(page, 'Resize sessions list').getAttribute('aria-valuenow')), 500);
});

test('Sessions ledger list is a mobile overlay drawer', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, b, openAgents } = await agentsFixture(t, browser, { viewport: mobile });
  await openAgents();
  await navigate(page, 'Sessions');

  const list = page.getByRole('region', { name: 'Sessions' });
  await list.waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('separator', { name: 'Resize sessions list', exact: true }).count(), 0);
  await b('Show sessions list').click();
  await list.waitFor();
  const box = await list.boundingBox();
  assert.ok(box && box.width <= mobile.width * 0.86 + 1, 'the sessions list is an overlay drawer');
  await b('Close sessions list').click();
  await list.waitFor({ state: 'hidden' });
});

test('Developer terminal collapses, resizes, maximizes, and persists on desktop', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openAgents } = await agentsFixture(t, browser, { viewport: desktop });
  await openAgents();

  await b('Developer').click();
  const terminal = page.getByRole('region', { name: 'Terminal' });
  await terminal.waitFor();
  await page.getByText('Fixture terminal unavailable').waitFor();
  const ptyCount = state.ptyDirectories.length;
  assert.ok(ptyCount >= 1, 'opening Developer starts one terminal session');
  if (process.env.TERMINAL_DESKTOP_CAPTURE) await page.screenshot({ path: process.env.TERMINAL_DESKTOP_CAPTURE, animations: 'disabled' });

  const handle = separator(page, 'Resize terminal');
  await handle.waitFor();
  assert.equal(await handle.getAttribute('aria-orientation'), 'horizontal');
  assert.equal(await handle.getAttribute('aria-valuemin'), '140');
  assert.equal(await handle.getAttribute('aria-valuemax'), '640');

  await handle.focus();
  await page.keyboard.press('End');
  await waitForSize(page, 'Resize terminal', 640);
  await page.keyboard.press('Home');
  await waitForSize(page, 'Resize terminal', 140);
  await page.keyboard.press('ArrowUp');
  await waitForSize(page, 'Resize terminal', 160);
  await page.keyboard.press('ArrowDown');
  await waitForSize(page, 'Resize terminal', 140);

  const box = await handle.boundingBox();
  assert.ok(box);
  const centerX = box.x + box.width / 2;
  const centerY = box.y + box.height / 2;
  await page.mouse.move(centerX, centerY);
  await page.mouse.down();
  await page.mouse.move(centerX, centerY - 90);
  await page.waitForFunction(() => Number(document.querySelector('[aria-label="Resize terminal"]')?.getAttribute('aria-valuenow')) > 140);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await waitForSize(page, 'Resize terminal', 140);

  await page.mouse.move(centerX, centerY);
  await page.mouse.down();
  await page.mouse.move(centerX, centerY - 90);
  await page.mouse.up();
  await page.waitForFunction(() => Number(document.querySelector('[aria-label="Resize terminal"]')?.getAttribute('aria-valuenow')) > 200);

  await handle.dblclick();
  await waitForSize(page, 'Resize terminal', 320);

  await b('Collapse terminal').click();
  await page.waitForFunction(() => document.querySelector('.agent-terminal-drawer')?.classList.contains('collapsed'));
  await b('Expand terminal').waitFor();
  assert.equal(await page.locator('.agent-terminal-body').isHidden(), true);
  assert.equal(state.ptyDirectories.length, ptyCount, 'collapsing keeps the terminal session alive');

  await b('Developer').click();
  await page.waitForFunction(() => !document.querySelector('.agent-terminal-drawer')?.classList.contains('collapsed'));
  await b('Collapse terminal').click();
  await page.waitForFunction(() => document.querySelector('.agent-terminal-drawer')?.classList.contains('collapsed'));
  await b('Expand terminal').click();
  await waitForSize(page, 'Resize terminal', 320);
  await separator(page, 'Resize terminal').focus();
  await page.keyboard.press('End');
  await waitForSize(page, 'Resize terminal', 640);
  await b('Developer').click();
  await page.waitForFunction(() => document.querySelector('.agent-terminal-drawer')?.classList.contains('collapsed'));

  await openAgents();
  await b('Developer').click();
  await page.waitForFunction(() => document.querySelector('.agent-terminal-drawer')?.classList.contains('collapsed'));
  await b('Expand terminal').click();
  await waitForSize(page, 'Resize terminal', 640);

  await b('Maximize terminal').click();
  await page.waitForFunction(() => document.querySelector('.agent-terminal-drawer')?.classList.contains('maximized'));
  assert.equal(await separator(page, 'Resize terminal').count(), 0);

  await openAgents();
  await b('Developer').click();
  await page.waitForFunction(() => document.querySelector('.agent-terminal-drawer')?.classList.contains('maximized'));
  await b('Restore terminal').click();
  await page.waitForFunction(() => !document.querySelector('.agent-terminal-drawer')?.classList.contains('maximized'));
  await separator(page, 'Resize terminal').waitFor();

  await b('Close terminal').click();
  await terminal.waitFor({ state: 'hidden' });
});

test('Developer terminal is a full-screen overlay without resize controls on mobile', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, b, openAgents } = await agentsFixture(t, browser, { viewport: mobile });
  await openAgents();

  await b('Developer').click();
  const terminal = page.getByRole('region', { name: 'Terminal' });
  await terminal.waitFor();
  if (process.env.TERMINAL_MOBILE_CAPTURE) await page.screenshot({ path: process.env.TERMINAL_MOBILE_CAPTURE, animations: 'disabled' });

  assert.equal(await page.getByRole('separator', { name: 'Resize terminal', exact: true }).count(), 0);
  assert.equal(await b('Collapse terminal').count(), 0);
  assert.equal(await b('Maximize terminal').count(), 0);
  const box = await terminal.boundingBox();
  assert.ok(box && box.width >= mobile.width - 1, 'the terminal covers the mobile workspace width');
  assert.ok(box && box.height > mobile.height * 0.6, 'the terminal covers the mobile workspace height');

  await b('Close terminal').click();
  await terminal.waitFor({ state: 'hidden' });
});
