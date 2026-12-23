// Run from the root with npm run test:ui.
// Browser-only fixture. No listener, account, host, model call or real workspace.
import test from 'node:test';
import assert from 'node:assert/strict';
import { agentsFixture, asked } from './agents-fixture.mjs';
import { chromium } from 'playwright';

test('Agents chat controls complete their actions against isolated task fixtures', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, context, state, b, emit, openAgents, newTask } = await agentsFixture(t, browser);
  const { posts } = state;
  await openAgents();
  const input = page.getByRole('textbox', { name: 'Message the agent' }), composer = page.locator('.agent-composer');
  await input.fill('First line'); await input.press('Shift+Enter'); await input.pressSequentially('Second line'); assert.equal(await input.inputValue(), 'First line\nSecond line'); assert.ok(!posts.some(([, op]) => op.endsWith('prompt_async')));
  await input.fill('sent by Enter'); await input.press('Enter'); await b('Stop', composer).waitFor();
  assert.equal(await input.inputValue(), ''); assert.equal(posts.filter(([, op]) => op.endsWith('prompt_async')).length, 1);
  await b('Stop', composer).click(); await page.getByText('Abort refused').waitFor(); state.abortError = false; await b('Stop', composer).click();
  state.failPrompt = true; await input.fill('keep on failure'); await b('Send', composer).click(); await page.getByText('Prompt refused').waitFor(); assert.equal(await input.inputValue(), 'keep on failure');
  state.failPrompt = false; await b('Send', composer).click(); await b('Stop', composer).waitFor(); assert.equal(await input.inputValue(), '');
  state.pending = [{ ...asked, id: 'other', sessionID: 'someone-else' }, asked]; await emit('question.asked', asked);
  const form = page.getByRole('form', { name: 'Agent question' }); await form.waitFor(); await form.getByText('Question 1 of 2').waitFor(); assert.equal(await form.getByRole('checkbox').count(), 0); assert.equal(await b('Next', form).isDisabled(), true);
  await form.getByRole('radio').check(); await form.getByRole('textbox').fill('Custom'); assert.equal(await form.getByRole('radio').isChecked(), false);
  await b('Next', form).click(); await form.getByText('Question 2 of 2').waitFor(); assert.equal(await b('Send answers', form).isDisabled(), true);
  await form.getByLabel('Mon').check(); await b('Back', form).click(); assert.equal(await form.getByRole('textbox').inputValue(), 'Custom'); await form.getByRole('textbox').press('Enter'); assert.equal(await form.getByLabel('Mon').isChecked(), true); assert.equal(posts.filter(([, op]) => op.endsWith('/reply')).length, 0);
  await form.getByLabel('Mon').check(); await form.getByLabel('Tue').check(); await b('Send answers').click(); await page.getByText('Answer refused').waitFor(); await b('Send answers').click(); await form.waitFor({ state: 'hidden' }); assert.deepEqual(state.storedAnswers, [['Custom'], ['Mon', 'Tue']]);
  await emit('message.updated', { info: { id: 'm2', sessionID: 's1', role: 'assistant' } }); await emit('message.part.updated', { part: { id: 'p2', type: 'text', sessionID: 's1', messageID: 'm2', text: 'Answer' } }); await emit('message.part.delta', { partID: 'p2', messageID: 'm2', sessionID: 's1', field: 'text', delta: ' received' }); await page.getByText('Answer received', { exact: true }).waitFor(); await emit('session.idle', { sessionID: 's1' }); assert.equal(await b('Send', composer).isDisabled(), true);
  // A history request already in flight when streaming resumes must not roll back new text.
  let resume; state.heldHistory = new Promise(resolve => { resume = resolve; }); await Promise.all([page.waitForRequest(req => req.url().includes('/s1/message')), page.evaluate(() => window.agentEvents.onopen())]); await emit('message.part.delta', { partID: 'p2', messageID: 'm2', sessionID: 's1', field: 'text', delta: '!' }); await page.getByText('Answer received!', { exact: true }).waitFor(); await Promise.all([page.waitForResponse(res => res.url().includes('/s1/message')), Promise.resolve().then(resume)]); await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))); assert.equal(await page.getByText('Answer received!', { exact: true }).count(), 1);
  state.pending = [asked]; await page.reload(); await b('Agents').click(); await form.waitFor();
  await input.fill('Next turn draft'); assert.equal(await b('Send', composer).isDisabled(), true, 'A pending question must block another turn after reconnect'); await input.press('Enter'); assert.equal(await input.inputValue(), 'Next turn draft');
  await page.setViewportSize({ width: 390, height: 844 }); await page.waitForFunction(() => getComputedStyle(document.querySelector('.sidebar')).visibility === 'hidden'); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390); if (process.env.AGENT_QUESTION_CAPTURE) await form.screenshot({ path: process.env.AGENT_QUESTION_CAPTURE }); await b('Dismiss question').click(); await form.waitFor({ state: 'hidden' }); assert.ok(posts.some(([, op]) => op.endsWith('/reject'))); await page.setViewportSize({ width: 1280, height: 900 });
  const side = page.getByRole('complementary', { name: 'Chats', exact: true });
  await b('Hide chat list').press('Enter'); await b('Show chat list').press('Space'); await b('Refresh chats').click(); await b('First chat', side).click();
  await page.getByRole('heading', { name: 'First chat' }).waitFor(); assert.equal(await input.inputValue(), 'Next turn draft');
  await emit('session.status', { sessionID: 's1', status: { type: 'retry' } }); await b('Stop', composer).waitFor(); await emit('session.error', { sessionID: 's1', error: { data: { message: 'Model unavailable' } } }); await page.getByText('Model unavailable').waitFor(); await b('Send', composer).waitFor();
  await page.locator('.agent-reasoning summary').click(); await page.getByText('Fixture detail').waitFor(); await page.locator('.agent-code').hover(); await b('Copy code').click(); await b('Copied').waitFor(); assert.match(await page.evaluate(() => navigator.clipboard.readText()), /let n = 1/);
  // Preview stays beside the chat; terminal lives behind the developer toggle.
  await page.frameLocator('iframe').getByText('Preview ready').waitFor(); await b('Reload').click(); await page.frameLocator('iframe').getByText('Preview ready').waitFor(); assert.ok(state.previewLoads >= 2); const [preview] = await Promise.all([context.waitForEvent('page'), page.getByRole('link', { name: 'Open', exact: true }).click()]); await preview.getByText('Preview ready').waitFor(); await preview.close();
  await b('Developer').click(); await page.getByText('Fixture terminal unavailable').waitFor(); await Promise.all([page.waitForResponse(r => r.url().includes('connect-token') && r.ok()), b('Reconnect').click()]); await page.locator('.xterm').waitFor(); await b('Close terminal').click();
  // A new task creates a task-scoped workspace and branch behind the scenes.
  await newTask();
  await page.getByRole('heading', { name: 'What should we work on?' }).waitFor();
  await input.fill('Hello new chat');
  assert.equal(await b('Send', composer).isEnabled(), true, 'A new chat should be ready for a prompt');
  await Promise.all([page.waitForResponse(response => response.url().includes('/s2/prompt_async')), b('Send', composer).click()]);
  await side.getByRole('group', { name: 'Second chat' }).waitFor();
  assert.equal(state.workspaceCreates.length, 1);
  assert.equal(state.workspaceCreates[0].taskSlug, 'hello-new-chat');
  assert.deepEqual(state.workspaceCreates[0].repos, [{ fullName: 'trentluce-personal/home-monitoring', branch: 'main' }]);
  await page.waitForFunction(() => window.agentEventsPath === '/api/agents/agent2/event');
  await emit('session.idle', { sessionID: 's2' }); await b('Send', composer).waitFor();
  await b('Edit Second chat', side).click(); await side.getByRole('textbox', { name: 'Chat title' }).fill('Working notes'); await side.getByRole('textbox', { name: 'Chat title' }).press('Enter'); await b('Working notes', side).waitFor();
  await b('Delete Working notes', side).click(); await b('Cancel', side).click(); assert.equal(state.sessionsByAgent.agent2.length, 1);
  await b('Delete Working notes', side).click(); await b('Confirm deletion', side).click(); await side.getByRole('group', { name: 'Working notes', exact: true }).waitFor({ state: 'hidden' }); assert.deepEqual(state.sessionsByAgent.agent2.map(s => s.id), []);
  await b('Delete First chat', side).click(); await b('Confirm deletion', side).click(); await side.getByRole('group', { name: 'First chat', exact: true }).waitFor({ state: 'hidden' });
  assert.deepEqual(state.sessionsByAgent.agent1.map(s => s.id), []);
  assert.equal(state.workspaces.length, 2); assert.ok(state.ptyClosed);
});

test('Agents refreshes a workspace from task details and reports verification', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openAgents } = await agentsFixture(t, browser);
  await openAgents();
  await b('Task details').click();
  const refreshed = page.waitForResponse(response => response.url().includes('/api/agents/agent1/refresh') && response.ok());
  await b('Refresh workspace').click();
  await refreshed;
  await page.getByText('Workspace refreshed (config abc123def456).').waitFor();
  assert.deepEqual(state.refreshes, ['agent1']);

  state.failRefresh = true;
  const failed = page.waitForResponse(response => response.url().includes('/api/agents/agent1/refresh'));
  await b('Refresh workspace').click();
  await failed;
  await page.getByText('Fixture refresh failed').waitFor();
  await b('Refresh workspace').waitFor();
  assert.equal(await b('Refresh workspace').isDisabled(), false);
});

test('Agents shows a useful error and clears pending when refresh returns a gateway error', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openAgents } = await agentsFixture(t, browser);
  state.failRefresh = true;
  state.failRefreshRaw = true;
  await openAgents();
  await b('Task details').click();
  const failed = page.waitForResponse(response => response.url().includes('/api/agents/agent1/refresh') && response.status() === 502);
  await b('Refresh workspace').click();
  await failed;
  await page.getByText('The server is unavailable or restarting (502). Try again in a moment.').waitFor();
  await b('Refresh workspace').waitFor();
  assert.equal(await b('Refresh workspace').isDisabled(), false);
});

test('Agents ignores transient 502 polls during a refresh', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, emit, openAgents } = await agentsFixture(t, browser);
  state.refreshDelayMs = 1200;
  state.refreshTransient = true;
  await openAgents();
  await b('Task details').click();
  const refreshed = page.waitForResponse(response => response.url().includes('/api/agents/agent1/refresh') && response.ok());
  await b('Refresh workspace').click();
  await page.getByRole('button', { name: 'Refreshing…' }).waitFor();
  const polled = page.waitForResponse(response => response.url().includes('/api/agents/agent1/question') && response.status() === 502);
  await emit('question.asked', { id: 'q-refresh', sessionID: 's1', questions: [] });
  await polled;
  await page.waitForTimeout(150);
  assert.equal(await page.getByText('The workspace request failed (502).').count(), 0);
  assert.equal(await page.getByText('The workspace is unavailable or restarting (502). Try again in a moment.').count(), 0);
  await refreshed;
  await b('Refresh workspace').waitFor();
  assert.equal(await page.locator('.agent-main .error-banner').count(), 0);
  assert.equal(await page.locator('.agent-chat .form-error').count(), 0);
});

test('Agents shows a friendly state when no preview server is running', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openAgents } = await agentsFixture(t, browser);
  state.previewAvailable = false;
  await openAgents();
  await page.getByRole('heading', { name: 'No preview server' }).waitFor();
  assert.equal(await page.locator('iframe[title="Agent preview"]').count(), 0);
  if (process.env.AGENT_PREVIEW_CAPTURE) await page.screenshot({ path: process.env.AGENT_PREVIEW_CAPTURE, animations: 'disabled' });
  await b('Reload preview').click();
  await page.getByRole('heading', { name: 'No preview server' }).waitFor();
});

test('Agents opens the read-only OpenCode log with refresh and a line cap', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openAgents } = await agentsFixture(t, browser);
  await openAgents();
  const firstLog = page.waitForResponse(response => response.url().includes('/logs/opencode?lines=200') && response.ok());
  await b('Logs').click();
  await firstLog;
  const panel = page.getByRole('region', { name: 'OpenCode log' });
  const output = panel.getByLabel('OpenCode log');
  await output.waitFor();
  assert.match(await output.innerText(), /ProviderModelNotFoundError/);
  assert.equal(await panel.getByRole('textbox').count(), 0, 'the log panel is read-only');
  assert.deepEqual(state.logRequests, [200]);

  const capped = page.waitForResponse(response => response.url().includes('/logs/opencode?lines=500') && response.ok());
  await panel.getByRole('combobox', { name: 'Log line count' }).selectOption('500');
  await capped;
  assert.deepEqual(state.logRequests, [200, 500]);

  const refreshed = page.waitForResponse(response => response.url().includes('/logs/opencode?lines=500') && response.ok());
  await panel.locator('.agent-log-toolbar').getByRole('button', { name: 'Refresh', exact: true }).click();
  await refreshed;
  assert.deepEqual(state.logRequests, [200, 500, 500]);

  state.logTruncatedBy = 'lines';
  const lineNote = page.waitForResponse(response => response.url().includes('/logs/opencode?lines=500') && response.ok());
  await panel.locator('.agent-log-toolbar').getByRole('button', { name: 'Refresh', exact: true }).click();
  await lineNote;
  await panel.getByText('Showing the last 2 lines; output is capped at 500 lines.').waitFor();

  state.logTruncatedBy = 'bytes';
  const byteNote = page.waitForResponse(response => response.url().includes('/logs/opencode?lines=500') && response.ok());
  await panel.locator('.agent-log-toolbar').getByRole('button', { name: 'Refresh', exact: true }).click();
  await byteNote;
  await panel.getByText('Showing the last 2 lines; output is capped at 256 KB.').waitFor();
  state.logTruncatedBy = null;

  state.logs = [];
  const empty = page.waitForResponse(response => response.url().includes('/logs/opencode?lines=500') && response.ok());
  await panel.locator('.agent-log-toolbar').getByRole('button', { name: 'Refresh', exact: true }).click();
  await empty;
  await panel.getByRole('heading', { name: 'No log lines yet' }).waitFor();

  state.failLogs = true;
  const failed = page.waitForResponse(response => response.url().includes('/logs/opencode?lines=500'));
  await panel.locator('.agent-log-toolbar').getByRole('button', { name: 'Refresh', exact: true }).click();
  await failed;
  await panel.getByRole('heading', { name: 'Log unavailable' }).waitFor();
  await panel.getByText('OpenCode log not found for this workspace.').waitFor();

  await page.frameLocator('iframe').getByText('Preview ready').waitFor();
  await b('Close logs', panel).click();
  await b('Developer').click();
  await page.getByText('Fixture terminal unavailable').waitFor();
  await b('Close terminal').click();

  state.logs = ['mobile log line'];
  state.failLogs = false;
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileOpen = page.waitForResponse(response => response.url().includes('/logs/opencode?lines=500') && response.ok());
  await b('Logs').click();
  await mobileOpen;
  const mobileLog = page.getByRole('region', { name: 'OpenCode log' });
  await mobileLog.getByLabel('OpenCode log').waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await b('Close logs', mobileLog).click();
});

test('Agents task switcher shows a loading state while tasks load', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, openAgents } = await agentsFixture(t, browser);
  let release;
  state.heldList = new Promise(resolve => { release = resolve; });
  await openAgents();
  const trigger = page.getByRole('button', { name: 'Switch chat, no chat selected' });
  await trigger.waitFor();
  await trigger.click();
  const switcher = page.getByRole('dialog', { name: 'Chat switcher' });
  await switcher.getByText('Loading chats…').waitFor();
  release();
  await page.getByRole('button', { name: 'Switch chat, current Task · first-chat' }).waitFor();
  await switcher.getByRole('listbox', { name: 'Chats and tasks' }).waitFor();
});

test('Agents exposes task context and an accessible task switcher without a workspace picker', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openAgents } = await agentsFixture(t, browser);
  const secondBranch = 'agent/22222222-2222-4222-8222-222222222222/second-task';
  state.workspaces.push({
    id: 'agent2', name: 'second-task', status: 'running', folder: '/workspace/Graph',
    repoFullName: 'trentluce-personal/Graph', repoBranch: secondBranch,
    repos: [{ fullName: 'trentluce-personal/Graph', branch: secondBranch, folder: '/workspace/Graph' }],
    harnessRepoFullName: 'trentluce-personal/Graph', harnessRepoBranch: secondBranch,
    taskId: '22222222-2222-4222-8222-222222222222', taskSlug: 'second-task',
    createdAt: '2026-12-05T00:00:00Z', updatedAt: '2026-12-05T00:00:00Z', lastOpenedAt: '2026-12-05T00:00:00Z',
  });
  await openAgents();
  const trigger = page.getByRole('button', { name: 'Switch chat, current Task · first-chat' });
  await trigger.waitFor();
  assert.equal(await trigger.getAttribute('aria-haspopup'), 'listbox');
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
  await trigger.getByText('Running', { exact: true }).waitFor();
  await trigger.getByText('home-monitoring', { exact: true }).waitFor();
  await trigger.getByText('agent/11111111-1111-4111-8111-111111111111/first-chat', { exact: true }).waitFor();
  assert.equal(await page.getByRole('combobox', { name: 'Task' }).count(), 0);

  await trigger.click();
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
  const switcher = page.getByRole('dialog', { name: 'Chat switcher' });
  await switcher.waitFor();
  const list = switcher.getByRole('listbox', { name: 'Chats and tasks' });
  const options = list.getByRole('option');
  assert.equal(await options.count(), 2);
  const current = list.getByRole('option', { name: /Task · first-chat/ });
  const other = list.getByRole('option', { name: /Task · second-task/ });
  assert.equal(await current.getAttribute('aria-selected'), 'true');
  assert.equal(await other.getAttribute('aria-selected'), 'false');
  await current.getByText('Running', { exact: true }).waitFor();
  await current.getByText('trentluce-personal/home-monitoring').waitFor();
  await current.getByText('agent/11111111-1111-4111-8111-111111111111/first-chat').waitFor();
  assert.match(await current.locator('.agent-task-option-activity').innerText(), /^Last active /);
  assert.equal(await switcher.getByRole('button', { name: 'New chat' }).count(), 1);
  assert.equal(await switcher.getByRole('button', { name: 'New task' }).count(), 1);
  assert.equal(await switcher.getByText('__new__').count(), 0);
  assert.ok(await current.evaluate(element => element === document.activeElement), 'the current task starts focused');

  const newChatAction = switcher.getByRole('button', { name: 'New chat' });
  const newTaskAction = switcher.getByRole('button', { name: 'New task' });
  await page.keyboard.press('End');
  assert.ok(await other.evaluate(element => element === document.activeElement), 'End focuses the last task');
  await page.keyboard.press('Home');
  assert.ok(await newChatAction.evaluate(element => element === document.activeElement), 'Home focuses the New chat action');
  await page.keyboard.press('ArrowDown');
  assert.ok(await newTaskAction.evaluate(element => element === document.activeElement), 'ArrowDown moves to the New task action');
  await page.keyboard.press('ArrowDown');
  assert.ok(await current.evaluate(element => element === document.activeElement), 'ArrowDown moves to the first task');
  await page.keyboard.press('ArrowUp');
  assert.ok(await newTaskAction.evaluate(element => element === document.activeElement), 'ArrowUp moves back to New task');
  await page.keyboard.press('ArrowUp');
  assert.ok(await newChatAction.evaluate(element => element === document.activeElement), 'ArrowUp moves back to New chat');
  await page.keyboard.press('End');
  assert.ok(await other.evaluate(element => element === document.activeElement), 'End focuses the last task');
  await page.keyboard.press('Escape');
  await switcher.waitFor({ state: 'hidden' });
  assert.ok(await trigger.evaluate(element => element === document.activeElement), 'Escape returns focus to the trigger');

  await trigger.click();
  await switcher.waitFor();
  await page.mouse.click(500, 400);
  await switcher.waitFor({ state: 'hidden' });

  await b('Task details').click();
  const drawer = page.getByRole('region', { name: 'Task context' });
  await drawer.waitFor();
  await drawer.getByText('11111111-1111-4111-8111-111111111111', { exact: true }).waitFor();
  await drawer.getByText('trentluce-personal/home-monitoring').waitFor();
  await drawer.getByText('agent/11111111-1111-4111-8111-111111111111/first-chat', { exact: true }).waitFor();
  await drawer.getByRole('button', { name: /Merge \/ clean up/ }).waitFor();
  await b('Close task details').click();
  await drawer.waitFor({ state: 'hidden' });

  await trigger.press('ArrowDown');
  await switcher.waitFor();
  const search = switcher.getByRole('textbox', { name: 'Filter chats' });
  await search.fill('second');
  assert.equal(await list.getByRole('option').count(), 1);
  await page.waitForFunction(() => document.querySelector('.agent-task-option.active .agent-task-option-label')?.textContent === 'Task · second-task');
  await search.press('Enter');
  await switcher.waitFor({ state: 'hidden' });
  const secondTrigger = page.getByRole('button', { name: 'Switch chat, current Task · second-task' });
  await secondTrigger.waitFor();
  assert.equal(await secondTrigger.getAttribute('aria-expanded'), 'false');

  await secondTrigger.click();
  await switcher.getByRole('button', { name: 'New task' }).click();
  await switcher.waitFor({ state: 'hidden' });
  const draftTrigger = page.getByRole('button', { name: 'Switch chat, new task' });
  await draftTrigger.waitFor();
  await draftTrigger.getByText('New task', { exact: true }).waitFor();
  assert.equal(await page.getByText('__new__').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'New workspace' }).count(), 0);
  assert.equal(await page.getByText('Agent workspace').count(), 0);
});

test('Agents GitHub banner hides Connect when GitHub is not configured', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, openAgents } = await agentsFixture(t, browser, {
    github: {
      connected: false,
      reason: 'not-configured',
      message: 'Set GITHUB_CLIENT_ID (and GITHUB_CLIENT_SECRET for one-click sign-in), or set GITHUB_TOKEN.',
      webFlowAvailable: false,
      deviceFlowAvailable: false,
    },
  });
  await openAgents();
  const banner = page.locator('.agent-github-card');
  await banner.waitFor();
  await banner.getByText('GitHub isn’t configured').waitFor();
  await banner.getByText('Set GITHUB_CLIENT_ID').waitFor();
  assert.equal(await banner.getByRole('button', { name: 'Connect GitHub' }).count(), 0);
  assert.equal(await banner.getByRole('button').count(), 1);
  await banner.getByRole('button', { name: 'Dismiss GitHub prompt' }).waitFor();
});

test('Agents GitHub banner stacks its action below the copy on mobile', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, openAgents } = await agentsFixture(t, browser, {
    viewport: { width: 390, height: 844 },
    github: { connected: false, reason: 'missing-token', message: 'Connect a GitHub account to list repositories.', webFlowAvailable: true, deviceFlowAvailable: true },
  });
  await openAgents();
  const banner = page.locator('.agent-github-card');
  await banner.waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  const body = await banner.locator('.agent-github-card-copy').boundingBox();
  const actions = await banner.locator('.agent-github-card-actions').boundingBox();
  assert.ok(body && actions && actions.y >= body.y + body.height, 'actions should stack below the copy on mobile');
});

test('Agents GitHub card floats over the chat without shifting the header', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, openAgents } = await agentsFixture(t, browser, {
    github: { connected: false, reason: 'missing-token', message: 'Connect a GitHub account to list repositories.', webFlowAvailable: true, deviceFlowAvailable: true },
  });
  await openAgents();
  const card = page.locator('.agent-github-card');
  await card.waitFor();
  const head = await page.locator('.agent-main-head').boundingBox();
  const cardBox = await card.boundingBox();
  assert.ok(head && cardBox);
  assert.equal(await card.evaluate(el => getComputedStyle(el).position), 'absolute');
  assert.ok(cardBox.y >= head.y + head.height, 'card should float below the header');
  await page.getByRole('button', { name: 'Dismiss GitHub prompt' }).click();
  await card.waitFor({ state: 'hidden' });
  const headAfter = await page.locator('.agent-main-head').boundingBox();
  assert.deepEqual({ y: headAfter.y, height: headAfter.height }, { y: head.y, height: head.height });
});

test('Agents GitHub card shows the device code while waiting and confirms success', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openAgents } = await agentsFixture(t, browser, {
    github: { connected: false, reason: 'missing-token', message: 'Connect a GitHub account to list repositories.', webFlowAvailable: true, deviceFlowAvailable: true },
  });
  await openAgents();
  const card = page.locator('.agent-github-card');
  await card.waitFor();
  await b('Connect GitHub', card).click();
  await card.getByRole('heading', { name: 'Waiting for GitHub authorization' }).waitFor();
  await card.getByText('ABCD-1234').waitFor();
  assert.equal(await card.getByRole('link', { name: /Open github.com\/login\/device/ }).count(), 1);
  state.githubPollResult = { status: 'connected', github: { connected: true, login: 'fixture' } };
  await card.getByRole('heading', { name: 'GitHub connected' }).waitFor();
  await card.getByText('Signed in as @fixture.').waitFor();
  await b('Dismiss', card).click();
  await card.waitFor({ state: 'hidden' });
});

test('Agents GitHub card reports a failed sign-in and offers a retry', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openAgents } = await agentsFixture(t, browser, {
    github: { connected: false, reason: 'missing-token', message: 'Connect a GitHub account to list repositories.', webFlowAvailable: true, deviceFlowAvailable: true },
  });
  state.failGithubDeviceStart = true;
  await openAgents();
  const card = page.locator('.agent-github-card');
  await card.waitFor();
  await b('Connect GitHub', card).click();
  await card.getByRole('heading', { name: 'Couldn’t connect GitHub' }).waitFor();
  await card.getByText('GitHub sign-in unavailable').waitFor();
  state.failGithubDeviceStart = false;
  await b('Try again', card).click();
  await card.getByRole('heading', { name: 'Waiting for GitHub authorization' }).waitFor();
});

test('Agents composer accepts a draft before a chat exists and carries it into a new chat', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openAgents } = await agentsFixture(t, browser);
  state.sessionsByAgent.agent1 = [];
  await openAgents();
  const input = page.getByRole('textbox', { name: 'Message the agent' });
  await input.waitFor();
  await page.getByRole('heading', { name: 'What should we work on?' }).waitFor();
  await input.click();
  await input.pressSequentially('early draft');
  assert.equal(await input.inputValue(), 'early draft');
  const side = page.getByRole('complementary', { name: 'Chats', exact: true });
  await b('New chat', side).click();
  await page.getByRole('heading', { name: 'What should we work on?' }).waitFor();
  assert.equal(await input.inputValue(), 'early draft');
});

test('Agents creates a chat when a prompt is sent from an empty task', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, openAgents } = await agentsFixture(t, browser);
  state.sessionsByAgent.agent1 = [];
  await openAgents();
  const input = page.getByRole('textbox', { name: 'Message the agent' });
  await input.waitFor();
  await page.getByRole('heading', { name: 'What should we work on?' }).waitFor();
  await input.fill('First prompt');
  await page.locator('.agent-composer').getByRole('button', { name: 'Send' }).click();
  const side = page.getByRole('complementary', { name: 'Chats', exact: true });
  await side.getByRole('group', { name: 'Second chat' }).waitFor();
  assert.equal(state.sessionsByAgent.agent1.length, 1);
  assert.ok(state.posts.some(([, op]) => op === 'session/s2/prompt_async'));
  assert.equal(await input.inputValue(), '');
});

test('Agents shows a sent prompt immediately in a new chat', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, emit, openAgents } = await agentsFixture(t, browser);
  state.sessionsByAgent.agent1 = [];
  await openAgents();
  const input = page.getByRole('textbox', { name: 'Message the agent' });
  await input.fill('First prompt');
  await page.locator('.agent-composer').getByRole('button', { name: 'Send' }).click();
  await page.locator('.agent-user-text').filter({ hasText: 'First prompt' }).waitFor({ timeout: 2000 });
  await page.getByText('Agent is working').waitFor();
  assert.equal(await page.getByRole('heading', { name: 'What should we work on?' }).count(), 0);
  if (process.env.AGENT_PROMPT_CAPTURE) await page.screenshot({ path: process.env.AGENT_PROMPT_CAPTURE });
  await page.waitForFunction(() => Boolean(window.agentEvents));
  await emit('message.updated', { info: { id: 'm-user', sessionID: 's2', role: 'user' } });
  await emit('message.part.updated', { part: { id: 'p-user', type: 'text', sessionID: 's2', messageID: 'm-user', text: 'First prompt' } });
  await page.waitForFunction(() => document.querySelectorAll('.agent-user-text').length === 1);
});

test('Agents creates and reuses a free-form chat from the sidebar', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, emit, openAgents } = await agentsFixture(t, browser);
  await openAgents();
  const side = page.getByRole('complementary', { name: 'Chats', exact: true });
  const created = page.waitForResponse(response => response.url().endsWith('/api/agents') && response.request().method() === 'POST');
  await b('New chat', side).click();
  await created;
  await side.getByRole('group', { name: 'Second chat' }).waitFor();
  assert.deepEqual(state.workspaceCreates, [{ name: '', repos: [] }]);
  const trigger = page.getByRole('button', { name: 'Switch chat, current No task · Free-form' });
  await trigger.waitFor();
  await trigger.getByText('No task · Free-form', { exact: true }).waitFor();
  await trigger.getByText('No repository', { exact: true }).waitFor();
  assert.equal(await page.getByRole('heading', { name: 'Second chat' }).count(), 1);
  await trigger.click();
  const switcher = page.getByRole('dialog', { name: 'Chat switcher' });
  const list = switcher.getByRole('listbox', { name: 'Chats and tasks' });
  await list.getByRole('option', { name: /No task · Free-form/ }).waitFor();
  await list.getByRole('option', { name: /Task · first-chat/ }).waitFor();
  assert.equal(await switcher.getByRole('button', { name: 'New chat' }).count(), 1);
  assert.equal(await switcher.getByRole('button', { name: 'New task' }).count(), 1);
  await page.keyboard.press('Escape');
  await switcher.waitFor({ state: 'hidden' });
  await side.getByRole('group', { name: 'Second chat' }).getByText('No task · Free-form').waitFor();
  await side.getByRole('group', { name: 'First chat' }).getByText('Task · first-chat').waitFor();

  const input = page.getByRole('textbox', { name: 'Message the agent' });
  await input.fill('Free-form prompt');
  await Promise.all([page.waitForResponse(response => response.url().includes('/s2/prompt_async')), page.locator('.agent-composer').getByRole('button', { name: 'Send' }).click()]);
  assert.equal(state.promptDirectories.at(-1), '/workspace');
  assert.ok(state.posts.some(([, op]) => op === 'session/s2/prompt_async'));
  await emit('session.idle', { sessionID: 's2' });

  await b('New chat', side).click();
  await side.getByRole('group', { name: 'Chat 2' }).waitFor();
  assert.equal(state.workspaceCreates.length, 1);
  assert.equal(state.sessionsByAgent.agent2.length, 2);
  assert.deepEqual(state.sessionDirectories, ['/workspace', '/workspace']);

  await side.getByRole('button', { name: 'First chat', exact: true }).click();
  await page.getByRole('heading', { name: 'First chat' }).waitFor();
  await page.getByRole('button', { name: 'Switch chat, current Task · first-chat' }).waitFor();
  await side.getByRole('button', { name: 'Second chat', exact: true }).click();
  await page.getByRole('heading', { name: 'Second chat' }).waitFor();
  await page.getByRole('button', { name: 'Switch chat, current No task · Free-form' }).waitFor();

  await b('Task details').click();
  const drawer = page.getByRole('region', { name: 'Task context' });
  await drawer.getByText('No task', { exact: true }).waitFor();
  const newTaskButton = drawer.getByRole('button', { name: 'New task', exact: true });
  assert.equal(await newTaskButton.getAttribute('title'), 'Starts a separate task; this chat stays free-form.');
  await newTaskButton.click();
  await page.getByRole('heading', { name: 'New task' }).waitFor();
  await page.getByRole('button', { name: 'Switch chat, new task' }).waitFor();
  await side.getByRole('group', { name: 'Second chat' }).waitFor();
  assert.equal(state.workspaceCreates.length, 1);
  assert.equal(state.sessionsByAgent.agent2.length, 2);
});

test('Agents creates a task and its branches from the first prompt', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openAgents, newTask } = await agentsFixture(t, browser, { scene: 'empty' });
  await openAgents();
  await newTask();
  await page.getByRole('heading', { name: 'What should we work on?' }).waitFor();
  const input = page.getByRole('textbox', { name: 'Message the agent' });
  await input.fill('Fix the preview');
  await Promise.all([page.waitForResponse(response => response.url().includes('/s2/prompt_async')), page.locator('.agent-composer').getByRole('button', { name: 'Send' }).click()]);
  const side = page.getByRole('complementary', { name: 'Chats', exact: true });
  await side.getByRole('group', { name: 'Second chat' }).waitFor();
  assert.equal(state.workspaceCreates.length, 1);
  const create = state.workspaceCreates[0];
  assert.match(create.taskId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(create.taskSlug, 'fix-the-preview');
  assert.deepEqual(create.repos, [{ fullName: 'trentluce-personal/home-monitoring', branch: 'main' }]);
  assert.equal(create.harnessRepo, 'trentluce-personal/home-monitoring');
  assert.equal(state.sessionsByAgent.agent2.length, 1);
  assert.ok(state.posts.some(([, op]) => op === 'session/s2/prompt_async'));
  await b('Task details').click();
  const drawer = page.getByRole('region', { name: 'Task context' });
  await drawer.getByText(`agent/${create.taskId}/fix-the-preview`).waitFor();
});

test('Agents adds repositories to a new task from task details', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openAgents, newTask } = await agentsFixture(t, browser, { scene: 'empty' });
  await openAgents();
  await newTask();
  await page.getByRole('heading', { name: 'What should we work on?' }).waitFor();
  const drawer = page.getByRole('region', { name: 'Task context' });
  await drawer.getByText('trentluce-personal/home-monitoring').waitFor();
  await page.waitForFunction(() => document.querySelectorAll('#agent-repo-options option').length === 2);
  const add = drawer.getByLabel('Add repository');
  await add.fill('trentluce-personal/application-workbench');
  await drawer.getByRole('button', { name: 'Add', exact: true }).click();
  await drawer.locator('.agent-repo-chip', { hasText: 'trentluce-personal/application-workbench' }).waitFor();
  await b('Close task details').click();
  const input = page.getByRole('textbox', { name: 'Message the agent' });
  await input.fill('Multi repo prompt');
  await Promise.all([page.waitForResponse(response => response.url().includes('/s2/prompt_async')), page.locator('.agent-composer').getByRole('button', { name: 'Send' }).click()]);
  const side = page.getByRole('complementary', { name: 'Chats', exact: true });
  await side.getByRole('group', { name: 'Second chat' }).waitFor();
  assert.deepEqual(state.workspaceCreates[0].repos, [
    { fullName: 'trentluce-personal/home-monitoring', branch: 'main' },
    { fullName: 'trentluce-personal/application-workbench', branch: 'main' },
  ]);
  assert.equal(state.workspaceCreates[0].harnessRepo, 'trentluce-personal/home-monitoring');
  assert.equal(state.sessionDirectories[0], '/workspace/home-monitoring');
  assert.equal(state.promptDirectories[0], '/workspace/home-monitoring');
});

test('Agents validates task repositories and can remove them', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, b, openAgents, newTask } = await agentsFixture(t, browser, { scene: 'empty' });
  await openAgents();
  await newTask();
  await page.getByRole('heading', { name: 'What should we work on?' }).waitFor();
  const drawer = page.getByRole('region', { name: 'Task context' });
  await page.waitForFunction(() => document.querySelectorAll('#agent-repo-options option').length === 2);
  const add = drawer.getByLabel('Add repository');
  await add.fill('trentluce-personal/home-monitoring');
  await drawer.getByRole('button', { name: 'Add', exact: true }).click();
  await drawer.getByText('Repositories must be unique.').waitFor();
  await add.fill('bad name');
  await drawer.getByRole('button', { name: 'Add', exact: true }).click();
  await drawer.getByText('Enter an owner/repo name.').waitFor();
  assert.equal(await drawer.getByRole('button', { name: 'Remove trentluce-personal/home-monitoring' }).isDisabled(), true);
  await add.fill('trentluce-personal/Graph');
  await drawer.getByRole('button', { name: 'Add', exact: true }).click();
  await drawer.locator('.agent-repo-chip', { hasText: 'trentluce-personal/Graph' }).waitFor();
  await drawer.getByRole('button', { name: 'Remove trentluce-personal/Graph' }).click();
  await drawer.locator('.agent-repo-chip', { hasText: 'trentluce-personal/Graph' }).waitFor({ state: 'hidden' });
});

test('Agents caps task repositories at six', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, b, openAgents, newTask } = await agentsFixture(t, browser, { scene: 'empty' });
  await openAgents();
  await newTask();
  await page.getByRole('heading', { name: 'What should we work on?' }).waitFor();
  const drawer = page.getByRole('region', { name: 'Task context' });
  await page.waitForFunction(() => document.querySelectorAll('#agent-repo-options option').length === 2);
  const add = drawer.getByLabel('Add repository');
  for (let index = 1; index <= 5; index += 1) {
    await add.fill(`owner/repo-${index}`);
    await drawer.getByRole('button', { name: 'Add', exact: true }).click();
  }
  assert.equal(await drawer.locator('.agent-repo-chip').count(), 6);
  await add.fill('owner/repo-6');
  await drawer.getByRole('button', { name: 'Add', exact: true }).click();
  await drawer.getByText('At most 6 repositories are supported.').waitFor();
  assert.equal(await drawer.locator('.agent-repo-chip').count(), 6);
});
