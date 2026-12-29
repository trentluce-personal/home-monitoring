// Run from the root with npm run test:ui.
// Browser-only fixture. No server, account, or external assets.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';
import { galleryFixture } from './gallery-fixture.mjs';

const desktop = { width: 1280, height: 900 };
const mobile = { width: 390, height: 844 };

function capturePath(name) {
  const dir = process.env.GALLERY_CAPTURE_DIR;
  if (!dir) return null;
  mkdirSync(dir, { recursive: true });
  return `${dir}/${name}.png`;
}

async function waitForText(frame, selector, expected) {
  await frame.waitForFunction(({ selector, expected }) => (
    document.querySelector(selector)?.textContent?.trim() === expected
  ), { selector, expected });
}

test('UI/UX Gallery renders the kit and supports theme, accent, requests, and replay', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, gallery, openGallery } = await galleryFixture(t, browser, { viewport: desktop });
  const { frame } = await openGallery();

  assert.equal(await gallery.locator('.kit-head h1').textContent(), 'Warm Steel');
  assert.equal(await gallery.locator('#palette .swatch').count(), 10);
  await waitForText(frame, '#reg .need .grpH .ct', '4');
  await waitForText(frame, '#reg .hist .grpH .ct', '5');

  const darkCapture = capturePath('gallery-desktop-dark');
  if (darkCapture) await page.screenshot({ path: darkCapture });

  await gallery.locator('#theme-toggle').click();
  await gallery.locator('html[data-theme="light"]').waitFor();
  const lightCapture = capturePath('gallery-desktop-light');
  if (lightCapture) await page.screenshot({ path: lightCapture });

  await gallery.locator('#accent-select').selectOption('brass');
  await gallery.locator('html[data-accent="brass"]').waitFor();

  await gallery.locator('#reg .need li.rw.pd').first().getByRole('button', { name: 'Approve', exact: true }).click();
  await waitForText(frame, '#reg .need .grpH .ct', '3');
  await waitForText(frame, '#reg .hist .grpH .ct', '6');
  assert.equal(await gallery.locator('#reg .hist li.rw.dn').first().locator('.stt').textContent(), 'approved');

  await gallery.locator('#reg .need li.rw.pd').first().getByRole('button', { name: 'Reject', exact: true }).click();
  await waitForText(frame, '#reg .need .grpH .ct', '2');
  await waitForText(frame, '#reg .hist .grpH .ct', '7');
  assert.equal(await gallery.locator('#reg .hist li.rw.dn').first().locator('.stt').textContent(), 'rejected');

  await gallery.locator('#reg .rst').click();
  await waitForText(frame, '#reg .need .grpH .ct', '4');
  await waitForText(frame, '#reg .hist .grpH .ct', '5');
  assert.equal(await gallery.locator('#reg .rst').count(), 0);

  await gallery.locator('#replay-reveal').click();
  await gallery.locator('html.intro').waitFor();
  await gallery.locator('html.intro').waitFor({ state: 'detached' });
});

test('UI/UX Gallery is always visible in the Tools nav and command palette for members', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const member = await galleryFixture(t, browser, { viewport: desktop, role: 'member' });
  await member.page.goto('https://fixture.invalid');
  await member.page.locator('.app-shell').waitFor();
  const toolsNav = member.page.locator('nav[aria-label="General navigation"] ul.workspace-nav-list').last();
  const labels = await toolsNav.locator('button.nav-item').evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label')));
  assert.deepEqual(labels, ['Agents', 'Sessions', 'Secrets', 'UI/UX Gallery']);
  assert.equal(await member.b('UI/UX Gallery').isVisible(), true);
  await member.b('Open command palette').click();
  await member.page.getByRole('combobox', { name: 'Search commands' }).fill('UI/UX Gallery');
  assert.equal(await member.page.getByRole('option', { name: /Go to UI\/UX Gallery/ }).count(), 1);
  await member.page.getByRole('option', { name: /Go to UI\/UX Gallery/ }).click();
  await member.page.getByRole('heading', { name: 'UI/UX Gallery', exact: true }).waitFor();
  await member.page.waitForFunction(() => {
    const iframe = document.querySelector('iframe[title="UI/UX Gallery"]');
    return Boolean(iframe?.contentDocument?.querySelector('#palette .swatch'));
  });
  assert.equal(await member.b('UI/UX Gallery').getAttribute('aria-current'), 'true');
});

test('UI/UX Gallery fits mobile without horizontal overflow or a second page scroll', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, openGallery } = await galleryFixture(t, browser, { viewport: mobile });
  const { frame } = await openGallery();

  const outer = await page.evaluate(() => ({
    horizontal: document.documentElement.scrollWidth - window.innerWidth,
    vertical: document.documentElement.scrollHeight - window.innerHeight,
  }));
  assert.ok(outer.horizontal <= 1, `outer page overflows horizontally: ${JSON.stringify(outer)}`);
  assert.ok(outer.vertical <= 1, `outer page scrolls vertically: ${JSON.stringify(outer)}`);

  const inner = await frame.evaluate(() => ({
    horizontal: document.documentElement.scrollWidth - window.innerWidth,
    bodyHorizontal: document.body.scrollWidth - window.innerWidth,
    scrollHeight: document.documentElement.scrollHeight,
    clientHeight: document.documentElement.clientHeight,
  }));
  assert.ok(inner.horizontal <= 1 && inner.bodyHorizontal <= 1, `gallery overflows horizontally: ${JSON.stringify(inner)}`);
  assert.ok(inner.scrollHeight > inner.clientHeight, `gallery content is not vertically scrollable: ${JSON.stringify(inner)}`);
  const scrolled = await frame.evaluate(() => {
    window.scrollTo(0, 200);
    return window.scrollY;
  });
  assert.ok(scrolled > 0, `gallery frame did not scroll vertically: scrollY=${scrolled}`);
  assert.equal(await page.evaluate(() => window.scrollY), 0, 'outer page should not scroll');

  const mobileCapture = capturePath('gallery-mobile');
  if (mobileCapture) await page.screenshot({ path: mobileCapture });

  const member = await galleryFixture(t, browser, { viewport: mobile, role: 'member' });
  await member.page.goto('https://fixture.invalid');
  await member.page.locator('.app-shell').waitFor();
  const menu = member.b('Open navigation');
  if (await menu.isVisible()) await menu.click();
  await member.b('UI/UX Gallery').waitFor();
  await member.b('UI/UX Gallery').click();
  await member.page.getByRole('heading', { name: 'UI/UX Gallery', exact: true }).waitFor();
  await member.page.waitForFunction(() => {
    const iframe = document.querySelector('iframe[title="UI/UX Gallery"]');
    return Boolean(iframe?.contentDocument?.querySelector('#palette .swatch'));
  });
  if (await menu.isVisible()) await menu.click();
  await member.b('Open command palette').click();
  await member.page.getByRole('combobox', { name: 'Search commands' }).fill('UI/UX Gallery');
  assert.equal(await member.page.getByRole('option', { name: /Go to UI\/UX Gallery/ }).count(), 1);
});
