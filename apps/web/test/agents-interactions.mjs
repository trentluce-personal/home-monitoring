// Run from the root with npm run test:ui.
// Browser-only fixture. No listener, account, host, model call or real workspace.
import test from 'node:test';
import assert from 'node:assert/strict';
import { agentsFixture, asked } from './agents-fixture.mjs';
import { chromium } from 'playwright';

test('Agents controls complete their actions against isolated workspace fixtures', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, context, state, b, emit, openAgents } = await agentsFixture(t, browser);
  const { posts } = state;
  await openAgents();
  const input=page.getByRole('textbox',{name:'Message the agent'}), composer=page.locator('.agent-composer');
  await input.fill('First line');await input.press('Shift+Enter');await input.pressSequentially('Second line');assert.equal(await input.inputValue(),'First line\nSecond line');assert.ok(!posts.some(([,op])=>op.endsWith('prompt_async')));
  await input.fill('sent by Enter');await input.press('Enter');await b('Stop',composer).waitFor();
  assert.equal(await input.inputValue(),'');assert.equal(posts.filter(([,op])=>op.endsWith('prompt_async')).length,1);
  await b('Stop',composer).click();await page.getByText('Abort refused').waitFor();state.abortError=false;await b('Stop',composer).click();
  state.failPrompt=true;await input.fill('keep on failure');await b('Send',composer).click();await page.getByText('Prompt refused').waitFor();assert.equal(await input.inputValue(),'keep on failure');
  state.failPrompt=false;await b('Send',composer).click();await b('Stop',composer).waitFor();assert.equal(await input.inputValue(),'');
  state.pending=[{...asked,id:'other',sessionID:'someone-else'},asked];await emit('question.asked',asked);
  const form=page.getByRole('form',{name:'Agent question'});await form.waitFor();await form.getByText('Question 1 of 2').waitFor();assert.equal(await form.getByRole('checkbox').count(),0);assert.equal(await b('Next',form).isDisabled(),true);
  await form.getByRole('radio').check();await form.getByRole('textbox').fill('Custom');assert.equal(await form.getByRole('radio').isChecked(),false);
  await b('Next',form).click();await form.getByText('Question 2 of 2').waitFor();assert.equal(await b('Send answers',form).isDisabled(),true);
  await form.getByLabel('Mon').check();await b('Back',form).click();assert.equal(await form.getByRole('textbox').inputValue(),'Custom');await form.getByRole('textbox').press('Enter');assert.equal(await form.getByLabel('Mon').isChecked(),true);assert.equal(posts.filter(([,op])=>op.endsWith('/reply')).length,0);
  await form.getByLabel('Mon').check();await form.getByLabel('Tue').check();await b('Send answers').click();await page.getByText('Answer refused').waitFor();await b('Send answers').click();await form.waitFor({state:'hidden'});assert.deepEqual(state.storedAnswers,[['Custom'],['Mon','Tue']]);
  await emit('message.updated',{info:{id:'m2',sessionID:'s1',role:'assistant'}});await emit('message.part.updated',{part:{id:'p2',type:'text',sessionID:'s1',messageID:'m2',text:'Answer'}});await emit('message.part.delta',{partID:'p2',messageID:'m2',sessionID:'s1',field:'text',delta:' received'});await page.getByText('Answer received',{exact:true}).waitFor();await emit('session.idle',{sessionID:'s1'});assert.equal(await b('Send',composer).isDisabled(),true);
  // A history request already in flight when streaming resumes must not roll back new text.
  let resume;state.heldHistory=new Promise(resolve=>{resume=resolve;});await Promise.all([page.waitForRequest(req=>req.url().includes('/s1/message')),page.evaluate(()=>window.agentEvents.onopen())]);await emit('message.part.delta',{partID:'p2',messageID:'m2',sessionID:'s1',field:'text',delta:'!'});await page.getByText('Answer received!',{exact:true}).waitFor();await Promise.all([page.waitForResponse(res=>res.url().includes('/s1/message')),Promise.resolve().then(resume)]);await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));assert.equal(await page.getByText('Answer received!',{exact:true}).count(),1);
  state.pending=[asked];await page.reload();await b('Agents').click();await form.waitFor();
  await input.fill('Next turn draft');assert.equal(await b('Send',composer).isDisabled(),true,'A pending question must block another turn after reconnect');await input.press('Enter');assert.equal(await input.inputValue(),'Next turn draft');
  await page.setViewportSize({width:390,height:844});await page.waitForFunction(()=>getComputedStyle(document.querySelector('.sidebar')).visibility==='hidden');assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390);if(process.env.AGENT_QUESTION_CAPTURE)await form.screenshot({path:process.env.AGENT_QUESTION_CAPTURE});await b('Dismiss question').click();await form.waitFor({state:'hidden'});assert.ok(posts.some(([,op])=>op.endsWith('/reject')));await page.setViewportSize({width:1280,height:900});
  const side=page.getByRole('complementary',{name:'Chats',exact:true});
  await b('Hide chat list').press('Enter');await b('Show chat list').press('Space');await b('Refresh chats').click();await b('New chat',side).click();await b('Second chat',side).click();await b('First chat',side).click();
  await b('Preview').click();await b('Chat').click();await page.getByRole('heading',{name:'First chat'}).waitFor();assert.equal(await input.inputValue(),'Next turn draft');
  await emit('session.status',{sessionID:'s1',status:{type:'retry'}});await b('Stop',composer).waitFor();await emit('session.error',{sessionID:'s1',error:{data:{message:'Model unavailable'}}});await page.getByText('Model unavailable').waitFor();await b('Send',composer).waitFor();
  await b('Edit Second chat',side).click();await side.getByRole('textbox',{name:'Chat title'}).fill('Working notes');await side.getByRole('textbox',{name:'Chat title'}).press('Enter');await b('Working notes',side).waitFor();assert.equal(await input.inputValue(),'Next turn draft');
  await b('Delete Working notes',side).click();await b('Cancel',side).click();assert.equal(state.sessionsByAgent.agent1.length,2);
  await b('Delete Working notes',side).click();await b('Confirm deletion',side).click();await side.getByRole('group',{name:'Working notes',exact:true}).waitFor({state:'hidden'});assert.deepEqual(state.sessionsByAgent.agent1.map(s=>s.id),['s1']);assert.equal(await input.inputValue(),'Next turn draft');
  await page.locator('.agent-reasoning summary').click();await page.getByText('Fixture detail').waitFor();await page.locator('.agent-code').hover();await b('Copy code').click();await b('Copied').waitFor();assert.match(await page.evaluate(()=>navigator.clipboard.readText()),/let n = 1/);
  await b('Preview').click();await page.frameLocator('iframe').getByText('Preview ready').waitFor();await b('Reload').click();await page.frameLocator('iframe').getByText('Preview ready').waitFor();assert.ok(state.previewLoads>=2);const [preview]=await Promise.all([context.waitForEvent('page'),page.getByRole('link',{name:'Open',exact:true}).click()]);await preview.getByText('Preview ready').waitFor();await preview.close();
  await b('Terminal').click();await page.getByText('Fixture terminal unavailable').waitFor();await Promise.all([page.waitForResponse(r=>r.url().includes('connect-token')&&r.ok()),b('Reconnect').click()]);await page.locator('.xterm').waitFor();await b('Chat').click();
  await b('New chat',side).click();
  await page.getByRole('heading', { name: 'What should we work on?' }).waitFor();
  await input.fill('Hello new chat');
  assert.equal(await b('Send', composer).isEnabled(), true, 'A new chat should be ready for a prompt');
  await b('Delete First chat',side).click();await b('Confirm deletion',side).click();await side.getByRole('group',{name:'First chat',exact:true}).waitFor({state:'hidden'});
  assert.deepEqual(state.sessionsByAgent.agent1.map(s=>s.id),['s2']);
  assert.equal(state.workspaces.length,1);assert.ok(state.ptyClosed);
});

test('Agents shows a friendly state when no preview server is running', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openAgents } = await agentsFixture(t, browser);
  state.previewAvailable = false;
  await openAgents();
  await b('Preview').click();
  await page.getByRole('heading', { name: 'No preview server' }).waitFor();
  assert.equal(await page.locator('iframe[title="Agent preview"]').count(), 0);
  if (process.env.AGENT_PREVIEW_CAPTURE) await page.screenshot({ path: process.env.AGENT_PREVIEW_CAPTURE, animations: 'disabled' });
  await b('Reload preview').click();
  await page.getByRole('heading', { name: 'No preview server' }).waitFor();
});

test('Agents has a workspace selector', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const theme = process.env.AGENT_WORKSPACE_MENU_THEME === 'light' ? 'light' : 'dark';
  const mobile = process.env.AGENT_WORKSPACE_MENU_VIEWPORT === 'mobile';
  const { page, openAgents } = await agentsFixture(t, browser, { theme, ...(mobile ? { viewport: { width: 390, height: 844 } } : {}) });
  await openAgents();
  if (mobile) {
    const show = page.getByRole('button', { name: 'Show chat list' });
    await show.waitFor({ timeout: 10000 }).catch(() => {});
    if (await show.count()) await show.click();
  }
  const trigger = page.getByRole('button', { name: 'Agent workspace: Fixture (running)' });
  await trigger.waitFor();
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
  await trigger.click();
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
  const listbox = page.getByRole('listbox', { name: 'Agent workspace' });
  await listbox.waitFor();
  const option = page.getByRole('option', { name: /Fixture/ });
  await option.waitFor();
  assert.equal(await option.getAttribute('aria-selected'), 'true');
  if (process.env.AGENT_WORKSPACE_MENU_CAPTURE) await page.screenshot({ path: process.env.AGENT_WORKSPACE_MENU_CAPTURE, animations: 'disabled' });
  await page.keyboard.press('Escape');
  await listbox.waitFor({ state: 'hidden' });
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

test('Agents GitHub card floats over the workspace without shifting the header', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, openAgents } = await agentsFixture(t, browser, {
    github: { connected: false, reason: 'missing-token', message: 'Connect a GitHub account to list repositories.', webFlowAvailable: true, deviceFlowAvailable: true },
  });
  await openAgents();
  const card = page.locator('.agent-github-card');
  await card.waitFor();
  const head = await page.locator('.agent-main-head').boundingBox();
  const tabs = await page.locator('.agent-tabs').boundingBox();
  const cardBox = await card.boundingBox();
  const tabButtons = await page.locator('.agent-tabs button').evaluateAll(buttons => buttons.map(button => {
    const r = button.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  }));
  assert.ok(head && tabs && cardBox);
  assert.equal(await card.evaluate(el => getComputedStyle(el).position), 'absolute');
  assert.ok(cardBox.y >= tabs.y + tabs.height, 'card should float below the tab bar');
  assert.ok(tabButtons.every(button => cardBox.x >= button.x + button.w || cardBox.x + cardBox.width <= button.x || cardBox.y >= button.y + button.h || cardBox.y + cardBox.height <= button.y), 'card should not cover the tab controls');
  await page.getByRole('button', { name: 'Dismiss GitHub prompt' }).click();
  await card.waitFor({ state: 'hidden' });
  const headAfter = await page.locator('.agent-main-head').boundingBox();
  const tabsAfter = await page.locator('.agent-tabs').boundingBox();
  assert.deepEqual({ y: headAfter.y, height: headAfter.height }, { y: head.y, height: head.height });
  assert.deepEqual({ y: tabsAfter.y, height: tabsAfter.height }, { y: tabs.y, height: tabs.height });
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
  await side.getByRole('group', { name: 'Second chat' }).waitFor();
  assert.equal(await input.inputValue(), 'early draft');
});

test('Agents creates a chat when a prompt is sent from an empty workspace', async t => {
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

test('Agents creates a workspace from the selected repository and branch', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openAgents } = await agentsFixture(t, browser, { scene: 'empty' });
  await openAgents();
  await page.getByRole('heading', { name: 'No workspace yet' }).waitFor();
  const repo = page.getByLabel('Repository');
  const branch = page.getByLabel('Branch');
  assert.equal(await repo.inputValue(), 'trentluce-personal/application-workbench');
  assert.equal(await branch.inputValue(), 'main');
  assert.equal(state.workspaces.length, 0);
  await page.waitForFunction(() => document.querySelectorAll('#agent-workspace-repos option').length === 2);
  await repo.fill('trentluce-personal/home-monitoring');
  assert.equal(await branch.inputValue(), 'develop');
  await branch.fill('feature/agents');
  await b('Create workspace').click();
  await page.getByRole('heading', { name: 'What should we work on?' }).waitFor();
  assert.deepEqual(state.workspaceCreates[0].repo, { fullName: 'trentluce-personal/home-monitoring', branch: 'feature/agents' });
  assert.equal(state.sessionsByAgent.agent2.length, 1);
});

test('Agents opens the new workspace dialog with the default repository', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, b, openAgents } = await agentsFixture(t, browser);
  await openAgents();
  await b('New workspace').click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  assert.equal(await dialog.getByLabel('Repository').inputValue(), 'trentluce-personal/application-workbench');
  assert.equal(await dialog.getByLabel('Branch').inputValue(), 'main');
  if (process.env.AGENT_WORKSPACE_CAPTURE) await page.screenshot({ path: process.env.AGENT_WORKSPACE_CAPTURE, animations: 'disabled' });
  await b('Cancel', dialog).click();
  await dialog.waitFor({ state: 'hidden' });
});

test('Agents creates a multi-repo workspace from a harness and sibling repositories', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, state, b, openAgents } = await agentsFixture(t, browser, { scene: 'empty' });
  await openAgents();
  await page.getByRole('heading', { name: 'No workspace yet' }).waitFor();
  assert.equal(await page.getByLabel('Harness repository').inputValue(), 'trentluce-personal/application-workbench');
  assert.equal(await page.getByLabel('Harness branch').inputValue(), 'main');
  await page.waitForFunction(() => document.querySelectorAll('#agent-workspace-repos option').length === 2);
  await b('Add repository').click();
  const sibling = page.getByLabel('Sibling repository 1');
  await sibling.fill('trentluce-personal/home-monitoring');
  assert.equal(await page.getByLabel('Sibling branch 1').inputValue(), 'develop');
  await b('Create workspace').click();
  await page.getByRole('heading', { name: 'What should we work on?' }).waitFor();
  assert.deepEqual(state.workspaceCreates[0], {
    name: '',
    repos: [
      { fullName: 'trentluce-personal/application-workbench', branch: 'main' },
      { fullName: 'trentluce-personal/home-monitoring', branch: 'develop' },
    ],
    harnessRepo: 'trentluce-personal/application-workbench',
  });
  assert.equal(state.workspaceCreates[0].repo, undefined);
  assert.deepEqual(state.sessionDirectories, ['/workspace/application-workbench']);
  await page.getByText('trentluce-personal/application-workbench · main').waitFor();
  await page.getByText('trentluce-personal/home-monitoring · develop').waitFor();
  await page.getByText('harness', { exact: true }).waitFor();
  const input = page.getByRole('textbox', { name: 'Message the agent' });
  await input.fill('Multi repo prompt');
  await Promise.all([
    page.waitForResponse(response => response.url().includes('/s2/prompt_async')),
    page.locator('.agent-composer').getByRole('button', { name: 'Send' }).click(),
  ]);
  assert.equal(state.promptDirectories[0], '/workspace/application-workbench');
});

test('Agents validates sibling repositories and can remove them', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, b, openAgents } = await agentsFixture(t, browser, { scene: 'empty' });
  await openAgents();
  await page.getByRole('heading', { name: 'No workspace yet' }).waitFor();
  await page.waitForFunction(() => document.querySelectorAll('#agent-workspace-repos option').length === 2);
  await b('Add repository').click();
  const sibling = page.getByLabel('Sibling repository 1');
  await sibling.fill('trentluce-personal/application-workbench');
  await page.getByText('Repositories must be unique.').waitFor();
  assert.equal(await b('Create workspace').isDisabled(), true);
  await sibling.fill('');
  await page.getByText('Each sibling repository needs an owner/repo name.').waitFor();
  assert.equal(await b('Create workspace').isDisabled(), true);
  await b('Remove repository 1').click();
  assert.equal(await page.getByLabel('Sibling repository 1').count(), 0);
  await page.getByText('Repositories must be unique.').waitFor({ state: 'hidden' });
  assert.equal(await b('Create workspace').isEnabled(), true);
});

test('Agents validates branches and the repository cap', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const { page, b, openAgents } = await agentsFixture(t, browser, { scene: 'empty' });
  await openAgents();
  await page.getByRole('heading', { name: 'No workspace yet' }).waitFor();
  await page.waitForFunction(() => document.querySelectorAll('#agent-workspace-repos option').length === 2);
  await page.getByLabel('Harness branch').fill('bad branch');
  await page.getByText('Enter a valid harness branch.').waitFor();
  assert.equal(await b('Create workspace').isDisabled(), true);
  await page.getByLabel('Harness branch').fill('main');
  assert.equal(await b('Create workspace').isEnabled(), true);
  for (let index = 1; index <= 5; index += 1) {
    await b('Add repository').click();
    await page.getByLabel(`Sibling repository ${index}`).fill(`owner/repo-${index}`);
  }
  assert.equal(await b('Create workspace').isEnabled(), true);
  await b('Add repository').click();
  await page.getByText('At most 6 repositories are supported.').waitFor();
  assert.equal(await b('Create workspace').isDisabled(), true);
});
