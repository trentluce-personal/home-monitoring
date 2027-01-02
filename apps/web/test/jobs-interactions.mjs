// Run from the root with npm run test:ui.
// Browser-only fixture. No listener, account, agent host, or real jobs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { jobsFixture } from './jobs-fixture.mjs';

async function launch(t, options) {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  return jobsFixture(t, browser, options);
}

test('board sorts jobs into columns with notes and evidence', async t => {
  const { page, openJobs } = await launch(t);
  await openJobs();
  const titles = async name => page.getByRole('region', { name: new RegExp(`^${name}`) }).getByRole('heading', { level: 3 }).allTextContents();
  assert.deepEqual(await titles('Waiting'), ['Tidy release notes']);
  assert.deepEqual(await titles('Working'), ['Add search filter']);
  assert.deepEqual(await titles('Needs you'), ['Pick accent colour']);
  assert.deepEqual(await titles('Ready to try'), ['Fix mobile header']);
  assert.deepEqual(await titles('Done / failed'), ['Upgrade the parser', 'Old experiment']);
  const ready = page.getByRole('listitem').filter({ hasText: 'Fix mobile header' });
  assert.equal(await ready.getByText('npm test: 214 passed').isVisible(), false);
  await ready.getByText('Evidence').click();
  await ready.getByText('npm test: 214 passed').waitFor();
  await ready.getByText('agent/t4/fix-mobile-header').waitFor();
});

test('cancel needs a second press and can be backed out', async t => {
  const { page, state, openJobs } = await launch(t);
  await openJobs();
  const button = page.getByRole('button', { name: 'Cancel job: Add search filter' });
  await button.focus();
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Confirm cancel: Add search filter' }).waitFor();
  await page.keyboard.press('Escape');
  await button.waitFor();
  assert.equal(state.cancelled.length, 0);
  await button.click();
  await page.getByRole('button', { name: 'Confirm cancel: Add search filter' }).click();
  await page.getByRole('region', { name: /^Done/ }).getByRole('heading', { name: 'Add search filter' }).waitFor();
  assert.deepEqual(state.cancelled, ['job-2']);
});

test('creating a job keeps the draft on failure, then adds it to Waiting', async t => {
  const { page, state, openJobs } = await launch(t);
  await openJobs();
  await page.getByRole('button', { name: 'New job' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Title').fill('Write the changelog');
  await dialog.getByLabel('Instructions').fill('Summarise this week.');
  await dialog.getByLabel('Repositories').fill('owner/demo, owner/other');
  state.createError = 'This task already has a job.';
  await dialog.getByRole('button', { name: 'Add job' }).click();
  await dialog.getByText('This task already has a job.').waitFor();
  assert.equal(await dialog.getByLabel('Title').inputValue(), 'Write the changelog');
  state.createError = '';
  await dialog.getByRole('button', { name: 'Add job' }).click();
  await dialog.waitFor({ state: 'detached' });
  await page.getByRole('region', { name: /^Waiting/ }).getByRole('heading', { name: 'Write the changelog' }).waitFor();
  assert.deepEqual(state.created.at(-1).repos, ['owner/demo', 'owner/other']);
});

test('a load failure is shown with a retry', async t => {
  const { page, state, openJobs } = await launch(t);
  state.listError = 'The agent host is unavailable.';
  await openJobs();
  await page.getByRole('alert').getByText('The agent host is unavailable.').waitFor();
  state.listError = '';
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByRole('heading', { name: 'Add search filter' }).waitFor();
});

test('Jobs is hidden when the flag is off or the user is a member', async t => {
  for (const options of [{ enabled: false }, { role: 'member' }]) {
    const { page, openApp } = await launch(t, options);
    await openApp();
    await page.getByRole('button', { name: 'Backlog', exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Jobs', exact: true }).count(), 0);
  }
});

test('mobile layout stacks columns without sideways scroll', async t => {
  const { page, openJobs } = await launch(t, { viewport: { width: 390, height: 844 }, theme: 'light' });
  await openJobs();
  await page.getByRole('heading', { name: 'Add search filter' }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
});
