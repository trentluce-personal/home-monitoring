// OpenCode plugin: only the chat holding a task's edit lock (Forge ledger) may
// change that task's files. Loaded by the central OpenCode server. It guards
// tool calls; it is not a sandbox (see the limits in the architecture doc).
//
// Environment: FORGE_TASK_ROOT, FORGE_API_URL, FORGE_GUARD_TOKEN or
// FORGE_GUARD_TOKEN_FILE (a read:backlog agent token).
import { readFileSync } from 'node:fs';
import { createGuard } from './guard-rules.js';

export const TaskGuard = async ({ client, directory }) => {
  const root = process.env.FORGE_TASK_ROOT;
  const api = process.env.FORGE_API_URL;
  const file = process.env.FORGE_GUARD_TOKEN_FILE;
  const token = file ? readFileSync(file, 'utf8').trim() : process.env.FORGE_GUARD_TOKEN;
  // Missing settings leave the guard unloaded, and the queue then refuses to send prompts.
  if (!root || !api || !token) {
    console.error('task guard is not configured');
    return {};
  }
  const check = createGuard({
    root,
    directory,
    // Subagents act for the chat that started them.
    async rootSession(id) {
      let current = id;
      for (let depth = 0; depth < 10; depth += 1) {
        const result = await client.session.get({ path: { id: current }, query: { directory } });
        if (!result.data) throw new Error('Task guard: could not identify the chat.');
        if (!result.data.parentID) return current;
        current = result.data.parentID;
      }
      throw new Error('Task guard: could not identify the chat.');
    },
    async heldTasks(sessionId) {
      const url = `${api}/api/agent/ledger/tasks?sessionId=${encodeURIComponent(sessionId)}&limit=200`;
      let response;
      try {
        response = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
      } catch {
        throw new Error('Task guard: the task ledger is unreachable, so nothing may be changed.');
      }
      if (!response.ok) throw new Error(`Task guard: the task ledger refused the lock check (${response.status}).`);
      const { tasks } = await response.json();
      return new Set(tasks.filter(task => task.editorSessionId === sessionId).map(task => task.id));
    },
  });
  return {
    // Its presence in the tool list tells the queue the guard is loaded.
    tool: {
      forge_task_guard: {
        description: 'Reports that the task edit guard is active.',
        args: {},
        execute: async () => 'Task edit guard is active.',
      },
    },
    'tool.execute.before': async (input, output) => check(input.tool, input.sessionID, output.args),
  };
};
