// OpenCode plugin: only the chat holding a task's edit lock (Forge ledger) may
// change that task's files. Loaded by the central OpenCode server. It guards
// tool calls; it is not a sandbox (see the limits in the architecture doc).
//
// Environment: FORGE_TASK_ROOT, FORGE_API_URL, FORGE_GUARD_TOKEN or
// FORGE_GUARD_TOKEN_FILE (a read:backlog agent token).
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const SAFE_TOOLS = new Set([
  'read', 'glob', 'grep', 'list', 'question', 'todowrite', 'todoread', 'webfetch', 'websearch', 'codesearch',
  'skill', 'task', 'lsp', 'invalid', 'forge_task_guard',
]);
const EDIT_TOOLS = new Set(['edit', 'write', 'multiedit', 'apply_patch', 'patch']);
const SHELL_TOOLS = new Set(['bash', 'shell']);

/** True only for commands that cannot write through their own syntax. */
export function readOnlyCommand(command) {
  if (/[<>`\n\r]|\$\(/.test(command)) return false;
  return command.split(/&&|\|\||;|\|/).every(part => {
    const words = part.trim().split(/\s+/);
    if (part.includes('&')) return false;
    if (['ls', 'cat', 'head', 'tail', 'grep', 'wc', 'pwd', 'cd', 'stat', 'echo'].includes(words[0])) return true;
    return words[0] === 'git' && ['status', 'diff', 'log', 'show'].includes(words[1])
      && !words.some(word => /^--(output|ext-diff|exec)/.test(word));
  });
}

/** Resolves symlinks, including for a file that does not exist yet. */
function real(path) {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(real(parent), basename(path));
}

const inside = (parent, child) => {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
};

function patchPaths(text) {
  return [...String(text ?? '').matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)]
    .map(match => match[1].trim());
}

export function createGuard({ root, directory, heldTasks, rootSession }) {
  const taskRoot = real(resolve(root));

  /** The task owning a path; null outside the task root; throws for protected paths. */
  function taskOf(path) {
    const target = real(resolve(directory, path));
    if (!inside(taskRoot, target)) return null;
    if (inside(real(directory), target) && real(directory) !== taskRoot) return null;
    const parts = relative(taskRoot, target).split(sep);
    if (!parts[0] || parts[0].startsWith('.') || parts.length < 2 || parts[1] === '.forge-task.json') {
      throw new Error(`Task guard: ${path} is managed by the server and cannot be changed.`);
    }
    let marker;
    try {
      marker = JSON.parse(readFileSync(join(taskRoot, parts[0], '.forge-task.json'), 'utf8'));
    } catch {
      throw new Error(`Task guard: ${path} is not in a known task folder.`);
    }
    return marker.taskId;
  }

  const refuse = taskId => new Error(`Task guard: this chat does not hold task ${taskId}. Only one chat edits a `
    + 'task at a time. Read and discuss it, or claim it with forge_ledger_task_claim when it is free.');

  return async function check(tool, sessionId, args = {}) {
    // The chat's own ledger tools are how it claims a task.
    if (SAFE_TOOLS.has(tool) || /^forge[_-]/.test(tool)) return;
    const holder = await rootSession(sessionId);
    if (EDIT_TOOLS.has(tool)) {
      const paths = tool === 'apply_patch' || tool === 'patch'
        ? patchPaths(args.patchText ?? args.patch)
        : [args.filePath, ...(args.edits ?? []).map(edit => edit.filePath)].filter(Boolean);
      if (!paths.length) throw new Error('Task guard: could not tell which files this would change.');
      const tasks = paths.map(taskOf).filter(Boolean);
      if (!tasks.length) return;
      const held = await heldTasks(holder);
      for (const taskId of tasks) if (!held.has(taskId)) throw refuse(taskId);
      return;
    }
    if (SHELL_TOOLS.has(tool)) {
      const command = String(args.command ?? '');
      if (readOnlyCommand(command)) return;
      const held = await heldTasks(holder);
      if (!held.size) {
        throw new Error('Task guard: this chat holds no task, so it may only run read-only commands '
          + '(ls, cat, grep, git status/diff/log). Claim a task to run anything else.');
      }
      if (/(^|[\s/'"=:])\.\.($|[\s/'";])/.test(command)) {
        throw new Error('Task guard: use full paths; ".." is not allowed in commands.');
      }
      const named = [args.workdir, args.cwd].filter(Boolean);
      for (const base of new Set([resolve(root), taskRoot])) {
        let from = command.indexOf(base);
        while (from >= 0) {
          named.push(command.slice(from).split(/[\s'";|&)<>]/)[0]);
          from = command.indexOf(base, from + base.length);
        }
      }
      for (const path of named) {
        const taskId = inside(taskRoot, real(resolve(directory, path))) ? taskOf(join(path, '_')) : null;
        if (taskId && !held.has(taskId)) throw refuse(taskId);
      }
      return;
    }
    // MCP and other tools: what they touch is unknown.
    if (!(await heldTasks(holder)).size) throw new Error(`Task guard: claim a task before using ${tool}.`);
  };
}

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
