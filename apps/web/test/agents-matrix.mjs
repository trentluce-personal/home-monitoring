import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { agentsFixture } from './agents-fixture.mjs';

let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome' }); });
after(async () => { await browser?.close(); });

const screens = { desktop: { width: 1280, height: 900 }, mobile: { width: 390, height: 844 } };
for (const [screen, viewport] of Object.entries(screens)) {
  for (const theme of ['light', 'dark']) {
    for (const scene of ['normal', 'empty', 'question', 'error']) {
      test(`${screen}/${theme}/${scene}`, async t => {
        const { page, state, b, openAgents } = await agentsFixture(t, browser, { viewport, theme, scene });
        await openAgents();
        const form = page.getByRole('form', { name: 'Agent question' });
        const alert = page.getByRole('alert').filter({ hasText: 'Fixture list unavailable' });
        const message = page.getByText('let n = 1;', { exact: true });
        const ready = { normal: message, empty: page.getByText('No agents yet.'), question: form, error: alert };
        await ready[scene].waitFor();
        assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width);
        const nav = page.getByRole('complementary', { name: 'Workspace navigation' });
        if (screen === 'mobile') {
          await nav.waitFor({ state: 'hidden' });
          assert.equal(await b('Open navigation').getAttribute('aria-expanded'), 'false');
        } else await nav.waitFor();
        if (process.env.UI_CAPTURE === '1') {
          await page.screenshot({ path: `artifacts/ui/agents/${screen}-${theme}-${scene}.png`, animations: 'disabled' });
        }

        if (scene === 'normal') {
          assert.equal(await b('Chat').getAttribute('aria-current'), 'page');
          await b('Hide agent list').press('Enter');
          await page.locator(':focus[aria-label="Show agent list"]').waitFor();
          await page.keyboard.press('Space');
          await page.locator(':focus[aria-label="Hide agent list"]').waitFor();
        } else if (scene === 'empty') {
          await page.getByRole('heading', { name: 'No agent selected' }).waitFor();
          await b('New Agent', page.getByRole('complementary', { name: 'Agents', exact: true })).press('Enter');
          await page.getByRole('heading', { name: 'Second fixture' }).waitFor();
          assert.equal(state.workspaces.length, 1);
        } else if (scene === 'question') {
          assert.ok(await b('Next', form).isDisabled());
          await form.getByRole('radio', { name: /Small/ }).press('Space');
          await b('Next', form).press('Enter');
          await form.locator('legend:focus').getByText('Question 2 of 2').waitFor();
          await page.keyboard.press('Tab');
          assert.ok(await form.getByRole('checkbox', { name: 'Mon' }).evaluate(el => el === document.activeElement));
        } else {
          state.failList = false;
          await b('Try again', alert).press('Enter');
          await message.waitFor();
          assert.equal(await alert.count(), 0);
        }
      });
    }
  }
}
