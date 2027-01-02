// A self-contained place to try central sessions: one OpenCode server with the
// task guard, the agent host queue, and the Forge API and web app, with a fake
// model, a demo repository and an in-memory ledger. Nothing leaves the
// container and nothing is kept. Started by scripts/try-central-sessions.sh.
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { ChatController } from '../apps/agent-host/src/chats/controller.ts';
import { TaskFolders } from '../apps/agent-host/src/chats/folders.ts';
import { httpOpenCodeClient } from '../apps/agent-host/src/chats/opencode.ts';
import { ChatStore } from '../apps/agent-host/src/chats/store.ts';
import { loadConfig } from '../apps/agent-host/src/config.ts';
import { createAgentHostServer } from '../apps/agent-host/src/server.ts';
import { MemorySecrets } from '../apps/api/test/helpers.ts';
import { MemoryLedger } from '../apps/api/test/memory-ledger.ts';
import { SecretsService } from '../apps/api/src/secrets.ts';
import { createApp } from '../apps/api/src/server.ts';
import { openStore } from '../apps/api/src/store.ts';

const repo = resolve(import.meta.dirname, '..');
const port = Number(process.env.TRY_PORT ?? 3790);
const root = `/tmp/try-${process.pid}`;
const tasks = join(root, 'tasks');
const home = join(root, 'home');
mkdirSync(tasks, { recursive: true });
mkdirSync(home, { recursive: true });
const sleep = ms => new Promise(done => setTimeout(done, ms));
const listen = (server, host = '127.0.0.1', at = 0) => new Promise(done => server.listen(at, host, () => done(server.address().port)));

// Fake model. "edit <text>" appends to code.txt, "run <command>" uses the shell,
// "ask" asks a question, "claim" claims the task; anything else gets a reply.
const text = content => (typeof content === 'string' ? content : (content ?? []).map(part => part.text ?? '').join(' '));
const model = createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  const payload = JSON.parse(body || '{}');
  const messages = payload.messages ?? [];
  const names = (payload.tools ?? []).map(tool => tool.function.name);
  const last = messages.findLastIndex(message => message.role === 'user');
  const said = text(messages[last]?.content).split('\n\n---\n')[0].trim();
  const results = messages.slice(last + 1).filter(message => message.role === 'tool');
  const all = messages.map(message => text(message.content)).join('\n');
  const folder = /- Task [\w-]+: ([^,]+), branch \S+, repositories ([\w.-]+)/.exec(all);
  const file = folder ? `${folder[1]}/${folder[2]}/code.txt` : null;
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (delta, finish = null) => response.write(`data: ${JSON.stringify({
    id: 'try', object: 'chat.completion.chunk', created: 0, model: 'fake', choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`);
  const call = (name, args) => {
    send({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
    send({}, 'tool_calls');
  };
  const say = words => { send({ role: 'assistant', content: words }); send({}, 'stop'); };
  const edit = /^edit\s+(.+)/is.exec(said);
  const run = /^run\s+(.+)/is.exec(said);
  await sleep(700);
  if (!names.length) say('Demo chat');
  else if (results.length) say(`Result:\n\n\`\`\`\n${text(results.at(-1).content).slice(0, 600)}\n\`\`\``);
  else if (/^ask\b/i.test(said) && names.includes('question')) {
    call('question', { questions: [{ question: 'Which colour?', header: 'Colour', options: [{ label: 'Orange', description: 'Forge' }, { label: 'Blue', description: 'Calm' }] }] });
  } else if ((edit || run) && !folder) say('This chat has no task. Link one in the Tasks strip or start a chat with a task.');
  else if (edit) call('bash', { command: `echo ${JSON.stringify(edit[1].replace(/[^\w .,-]/g, ''))} >> ${file} && cat ${file}`, description: 'edit the task code' });
  else if (run) call('bash', { command: run[1], workdir: `${folder[1]}/${folder[2]}`, description: 'run' });
  else say('I am the fake model. Try: `edit hello`, `ask`, or `run git status`.');
  response.end('data: [DONE]\n\n');
});
const modelPort = await listen(model);

// Demo repository.
const git = (...args) => execFileSync('git', ['-c', 'user.name=demo', '-c', 'user.email=demo@example.com', ...args], { stdio: 'pipe' });
git('init', '-q', '-b', 'main', join(root, 'source'));
writeFileSync(join(root, 'source', 'code.txt'), 'demo code\n');
git('-C', join(root, 'source'), 'add', '.');
git('-C', join(root, 'source'), 'commit', '-qm', 'demo');
git('clone', '-q', '--bare', join(root, 'source'), join(root, 'remote', 'demo', 'app.git'));

// Forge API and web app, with an in-memory ledger.
const persistence = new MemorySecrets();
const keyPath = join(root, 'secrets.key');
const token = (await new SecretsService(persistence, { keyPath }).createToken({ name: 'guard', scopes: ['read:backlog', 'write:backlog'] })).token;
const ledger = new MemoryLedger();
const now = { workspaceId: null, agent: null, startedAt: null, endedAt: null, summary: '', status: 'active' };
await ledger.upsertSession({ id: 'forge-owner', title: 'Tasks added in Forge', ...now });
await ledger.upsertTask({
  sessionId: 'forge-owner', slug: 'demo-task', title: 'Demo task', status: 'active', summary: '', backlogTaskId: null,
  workspaceId: null, blockers: [], repos: [{ fullName: 'demo/app' }], branches: [], pullRequests: [], artifacts: [],
});

const password = `try-${Math.random().toString(36).slice(2)}`;
const opencodePort = 31500;
const hostToken = `host-${Math.random().toString(36).slice(2)}`;
const hostConfig = loadConfig({ AGENT_HOST_TOKEN: hostToken, AGENT_WORKSPACE_ROOT: join(root, 'workspaces') });
const controller = new ChatController({
  store: new ChatStore(join(root, 'records')),
  folders: new TaskFolders({ root: tasks, gitBase: join(root, 'remote') }),
  opencode: httpOpenCodeClient(`http://127.0.0.1:${opencodePort}`, password),
  maxActive: 2,
  stallMs: 120_000,
  settleMs: 5_000,
});
const host = createAgentHostServer(hostConfig, { chats: controller, docker: { available: async () => false } });
const hostPort = await listen(host.server);

const app = createApp({
  dbPath: join(root, 'internal.sqlite'),
  secretsKeyPath: keyPath,
  webRoot: join(repo, 'apps/web/dist'),
  backlogStore: { ...openStore(join(root, 'backlog.sqlite')), ledger, secrets: persistence },
  env: {
    AUTH_MODE: 'off', AGENT_CENTRAL_SESSIONS: '1',
    AGENT_HOST_URL: `http://127.0.0.1:${hostPort}`, AGENT_HOST_TOKEN: hostToken,
  },
});
// The API only accepts localhost host names; the port is published on the host's loopback only.
await listen(app, '0.0.0.0', port);

const opencode = spawn('opencode', ['serve', '--hostname', '127.0.0.1', '--port', String(opencodePort)], {
  cwd: home,
  stdio: 'inherit',
  env: {
    PATH: process.env.PATH, HOME: home,
    OPENCODE_SERVER_PASSWORD: password, OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_ENABLE_QUESTION_TOOL: '1',
    FORGE_TASK_ROOT: tasks, FORGE_API_URL: `http://127.0.0.1:${port}`, FORGE_GUARD_TOKEN: token,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      model: 'demo/fake', small_model: 'demo/fake', permission: { '*': 'allow', external_directory: 'allow' },
      plugin: [`file://${join(repo, 'apps/agent-host/plugin/task-guard.js')}`],
      provider: { demo: { npm: '@ai-sdk/openai-compatible', options: { baseURL: `http://127.0.0.1:${modelPort}/v1`, apiKey: 'none' }, models: { fake: {} } } },
    }),
  },
});
opencode.on('exit', code => process.exit(code ?? 1));
await controller.load();
controller.start(700);
console.log(`\nREADY: open http://127.0.0.1:${port} and choose Agents, then "Central server".\n`);
