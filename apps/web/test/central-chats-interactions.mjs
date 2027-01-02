// Run from the root with npm run test:ui.
// Browser-only fixture. No listener, account, host, model call or real chat.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { agentsFixture } from './agents-fixture.mjs';

async function open(t, options) {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const fixture = await agentsFixture(t, browser, { central: { tasks: [], sessions: [] }, ...options });
  const state = { chats: [], calls: [], error: '' };
  await fixture.context.route('**/api/central-chats**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace('/api/central-chats', '');
    const body = request.method() === 'POST' ? request.postDataJSON() : null;
    if (body) state.calls.push([path, body]);
    if (state.error && body) return route.fulfill({ status: 409, json: { error: state.error } });
    if (!path && !body) return route.fulfill({ json: { chats: state.chats } });
    if (!path) {
      state.chats.push({ id: 'c1', title: body.title, status: 'needs_you', waitingOn: 'question', note: 'Which colour?', sessionId: null, taskIds: [], createdAt: '',
        request: { kind: 'question', id: 'q1', questions: [{ header: 'h', question: 'Which colour?', options: [{ label: 'Orange', description: '' }] }] } });
      return route.fulfill({ status: 201, json: { chat: state.chats[0] } });
    }
    const chat = state.chats[0];
    if (path.endsWith('/reply')) Object.assign(chat, { status: 'idle', waitingOn: null, request: null, note: 'Thanks.' });
    if (path.endsWith('/messages')) Object.assign(chat, { status: 'working', note: 'Working.' });
    if (path.endsWith('/stop')) Object.assign(chat, { status: 'idle', note: 'Stopped.' });
    return route.fulfill({ json: { chat, messages: [{ info: { id: 'm1', role: 'user' }, parts: [{ type: 'text', text: 'Do it\n\n---\nThis chat\'s session id is x.' }] }] } });
  });
  await fixture.openAgents();
  await fixture.page.getByRole('button', { name: 'Central server' }).click();
  return { ...fixture, central: state };
}

async function start(page) {
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  const form = page.getByRole('form', { name: 'New central chat' });
  await form.getByLabel('Title').fill('Try it');
  await form.getByLabel('First message').fill('Do it');
  await form.getByRole('button', { name: 'Start chat' }).click();
}

test('create a central chat, answer its question, send, and stop', async t => {
  const { page, central } = await open(t);
  await start(page);
  const question = page.getByRole('form', { name: 'Agent question' });
  await question.getByLabel('Orange').check();
  await question.getByRole('button', { name: 'Send answers' }).click();
  await question.waitFor({ state: 'detached' });
  await page.getByText('Do it', { exact: true }).waitFor();
  assert.equal(await page.getByText(/session id is/).count(), 0);
  const box = page.getByRole('textbox', { name: 'Message the agent' });
  await box.fill('next');
  await box.press('Enter');
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await page.getByRole('button', { name: 'Send', exact: true }).waitFor();
  assert.deepEqual(central.calls.map(item => item[0]), ['', '/c1/reply', '/c1/messages', '/c1/stop']);
  assert.deepEqual(central.calls[1][1], { answers: [['Orange']] });
});

test('a failed start keeps the draft, and the view fits a phone', async t => {
  const { page, central } = await open(t, { viewport: { width: 390, height: 844 }, theme: 'light' });
  central.error = 'The task edit guard is not loaded.';
  await start(page);
  await page.getByRole('alert').getByText('The task edit guard is not loaded.').waitFor();
  assert.equal(await page.getByLabel('Title').inputValue(), 'Try it');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
});
