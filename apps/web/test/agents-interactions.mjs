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
  await b('Hide agent list').press('Enter');await b('Show agent list').press('Space');await b('Refresh agents').click();await b('New chat').click();await page.locator('.agent-session-menu summary').filter({hasText:'Second chat'}).click();await b('First chat',page.locator('.agent-session-list')).click();
  const side=page.getByRole('complementary',{name:'Agents',exact:true});
  await b('Preview').click();await b('Chat').click();await page.locator('.agent-session-menu summary').filter({hasText:'First chat'}).waitFor();assert.equal(await input.inputValue(),'Next turn draft');
  await emit('session.status',{sessionID:'s1',status:{type:'retry'}});await b('Stop',composer).waitFor();await emit('session.error',{sessionID:'s1',error:{data:{message:'Model unavailable'}}});await page.getByText('Model unavailable').waitFor();await b('Send',composer).waitFor();
  await b('Edit Second chat',side).click();await side.getByRole('textbox',{name:'Chat title'}).fill('Working notes');await side.getByRole('textbox',{name:'Chat title'}).press('Enter');await b('Working notes',side).waitFor();assert.equal(await input.inputValue(),'Next turn draft');
  await b('Delete Working notes',side).click();await b('Cancel',side).click();assert.equal(state.sessionsByAgent.agent1.length,2);
  await b('Delete Working notes',side).click();await b('Confirm deletion',side).click();await side.getByRole('group',{name:'Working notes',exact:true}).waitFor({state:'hidden'});assert.deepEqual(state.sessionsByAgent.agent1.map(s=>s.id),['s1']);assert.equal(await input.inputValue(),'Next turn draft');
  await page.locator('.agent-reasoning summary').click();await page.getByText('Fixture detail').waitFor();await page.locator('.agent-code').hover();await b('Copy code').click();await b('Copied').waitFor();assert.match(await page.evaluate(()=>navigator.clipboard.readText()),/let n = 1/);
  await b('Preview').click();await page.frameLocator('iframe').getByText('Preview ready').waitFor();await b('Reload').click();await page.frameLocator('iframe').getByText('Preview ready').waitFor();assert.ok(state.previewLoads>=2);const [preview]=await Promise.all([context.waitForEvent('page'),page.getByRole('link',{name:'Open',exact:true}).click()]);await preview.getByText('Preview ready').waitFor();await preview.close();
  await b('Terminal').click();await page.getByText('Fixture terminal unavailable').waitFor();await Promise.all([page.waitForResponse(r=>r.url().includes('connect-token')&&r.ok()),b('Reconnect').click()]);await page.locator('.xterm').waitFor();await b('Chat').click();await b('New Agent').click();await page.getByRole('heading',{name:'Second fixture'}).waitFor();
  await page.getByRole('heading', { name: 'No conversations yet' }).waitFor();
  assert.equal(await side.getByRole('group', { name: 'First chat' }).count(), 0);
  await b('Fixture running', side).click();
  await b('Delete First chat',side).click();await b('Confirm deletion',side).click();await page.getByRole('heading',{name:'No conversations yet'}).waitFor();await b('Preview').click();await b('Chat').click();await page.getByRole('heading',{name:'No conversations yet'}).waitFor();assert.equal(state.sessionsByAgent.agent1.length,0,'Viewing a workspace should not create a replacement chat');await b('New chat').click();await input.fill('Back to chatting');assert.equal(await b('Send',composer).isEnabled(),true);
  await b('Stop',page.locator('.agent-main-actions')).click();await b('Start').click();await b('Delete').click();await b('Cancel').click();await b('Delete').click();await b('Delete',page.getByRole('dialog')).click();await page.getByRole('dialog').waitFor({state:'hidden'});
  assert.equal(state.workspaces.length,1);assert.ok(state.ptyClosed);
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
  const banner = page.locator('.agent-github-banner');
  await banner.waitFor();
  await banner.getByText('GitHub isn’t connected').waitFor();
  await banner.getByText('Set GITHUB_CLIENT_ID').waitFor();
  assert.equal(await banner.getByRole('button', { name: 'Connect GitHub' }).count(), 0);
  assert.equal(await banner.getByRole('button').count(), 0);
});
