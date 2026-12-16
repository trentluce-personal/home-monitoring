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
        const ready = { normal: message, empty: page.getByRole('heading', { name: 'What should we work on?' }), question: form, error: alert };
        await ready[scene].waitFor();
        assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width);
        assert.equal(await page.getByRole('button', { name: 'New workspace' }).count(), 0);
        const nav = page.getByRole('complementary', { name: 'Workspace navigation' });
        if (screen === 'mobile') {
          await nav.waitFor({ state: 'hidden' });
          assert.equal(await b('Open navigation').getAttribute('aria-expanded'), 'false');
        } else await nav.waitFor();
        if (process.env.UI_CAPTURE === '1') {
          await page.screenshot({ path: `artifacts/ui/agents/${screen}-${theme}-${scene}.png`, animations: 'disabled' });
        }

        if (scene === 'normal') {
          const preview = page.locator('.agent-preview-panel');
          if (screen === 'desktop') await preview.waitFor();
          else {
            await preview.waitFor({ state: 'hidden' });
            await b('Preview').click();
            await preview.waitFor();
            await b('Hide preview').click();
            await preview.waitFor({ state: 'hidden' });
          }
          if (screen === 'mobile') {
            await b('Show chat list').press('Enter');
            await page.locator(':focus[aria-label="Hide chat list"]').waitFor();
            await page.keyboard.press('Space');
            await page.locator(':focus[aria-label="Show chat list"]').waitFor();
          } else {
            await b('Hide chat list').press('Enter');
            await page.locator(':focus[aria-label="Show chat list"]').waitFor();
            await page.keyboard.press('Space');
            await page.locator(':focus[aria-label="Hide chat list"]').waitFor();
          }
        } else if (scene === 'empty') {
          assert.equal(state.workspaces.length, 0);
          const switcher = page.getByRole('button', { name: 'Switch task, no task selected' });
          await switcher.waitFor();
          await switcher.getByText('New chat', { exact: true }).waitFor();
          assert.equal(await page.getByRole('combobox', { name: 'Task' }).count(), 0);
          assert.equal(await page.getByRole('textbox', { name: 'Message the agent' }).isEnabled(), true);
        } else if (scene === 'question') {
          assert.ok(await b('Next', form).isDisabled());
          await form.getByRole('radio', { name: /Small/ }).press('Space');
          await b('Next', form).press('Enter');
          await form.locator('legend:focus').getByText('Question 2 of 2').waitFor();
          await page.keyboard.press('Tab');
          assert.ok(await form.getByRole('checkbox', { name: 'Mon' }).evaluate(el => el === document.activeElement));
        } else {
          const switcherTrigger = page.getByRole('button', { name: 'Switch task, no task selected' });
          await switcherTrigger.click();
          const switcher = page.getByRole('dialog', { name: 'Task switcher' });
          await switcher.getByRole('alert').filter({ hasText: 'Fixture list unavailable' }).waitFor();
          await page.keyboard.press('Escape');
          await switcher.waitFor({ state: 'hidden' });
          state.failList = false;
          await b('Try again', alert).press('Enter');
          await message.waitFor();
          assert.equal(await alert.count(), 0);
        }
      });
    }
  }
}
