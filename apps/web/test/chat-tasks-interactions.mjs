// Run from the root with npm run test:ui.
// Browser-only fixture. No listener, account, host, model call or real ledger.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { agentsFixture } from './agents-fixture.mjs';

const task = (id, title, sessionIds, editorSessionId = null) => ({
  id, key: id, sessionId: sessionIds[0], slug: id, title, status: 'active', summary: '', backlogTaskId: null,
  workspaceId: null, blockers: [], repos: [], branches: [], pullRequests: [], artifacts: [], sessionIds,
  editorSessionId, createdAt: '2026-12-07T00:00:00Z', updatedAt: '2026-12-07T00:00:00Z', endedAt: null,
});

const central = () => ({
  error: '',
  sessions: [{ id: 'other-chat', title: 'Review chat', tasks: [] }],
  tasks: [
    task('t1', 'Fix the header', ['s1']),
    task('t2', 'Add search', ['other-chat', 's1'], 'other-chat'),
    task('t3', 'Write docs', ['other-chat']),
  ],
});

async function open(t, options) {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const fixture = await agentsFixture(t, browser, options);
  await fixture.openAgents();
  await fixture.page.getByRole('heading', { name: 'First chat' }).waitFor();
  return fixture;
}

test('a chat shows its tasks, edits a free one, and releases it', async t => {
  const { page, state } = await open(t, { central: central() });
  const panel = page.locator('.chat-tasks');
  await panel.locator('summary').click();
  await panel.getByText('Editing in Review chat').waitFor();
  await panel.getByRole('button', { name: 'Edit here: Fix the header' }).click();
  await panel.getByText('Editing here').waitFor();
  await panel.getByRole('button', { name: 'Release: Fix the header' }).click();
  await panel.getByRole('button', { name: 'Edit here: Fix the header' }).waitFor();
  assert.deepEqual(state.shares.map(item => item.slice(0, 2)), [['claim', 't1'], ['release', 't1']]);
  assert.equal(state.shares[0][2].sessionId, 's1');
});

test('freeing another chat\'s task takes two presses, and a task can be linked', async t => {
  const { page, state } = await open(t, { central: central() });
  const panel = page.locator('.chat-tasks');
  await panel.locator('summary').click();
  await panel.getByRole('button', { name: 'Free: Add search' }).click();
  assert.equal(state.shares.length, 0);
  await panel.getByRole('button', { name: 'Confirm free: Add search' }).click();
  await panel.getByRole('button', { name: 'Edit here: Add search' }).waitFor();
  assert.deepEqual(state.shares[0][2], { force: true });
  await panel.getByLabel('Task to link').selectOption('t3');
  await panel.getByRole('button', { name: 'Link task' }).click();
  await panel.getByRole('button', { name: 'Edit here: Write docs' }).waitFor();
});

test('a refused claim is shown, and the panel fits a phone', async t => {
  const data = central();
  data.error = 'Another chat is editing this task.';
  const { page } = await open(t, { central: data, viewport: { width: 390, height: 844 }, theme: 'light' });
  const panel = page.locator('.chat-tasks');
  await panel.locator('summary').click();
  await panel.getByRole('button', { name: 'Edit here: Fix the header' }).click();
  await panel.getByRole('alert').getByText('Another chat is editing this task.').waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
});

test('the task strip is absent when central sessions are off', async t => {
  const { page } = await open(t);
  assert.equal(await page.locator('.chat-tasks').count(), 0);
});
