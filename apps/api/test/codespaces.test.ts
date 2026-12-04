import { test } from 'node:test';
import { createCodespaceService, type CodespaceDocker } from '../src/codespaces.ts';
import type { Codespace, CodespaceCreate, CodespacePatch, CodespaceStore } from '../src/backlog-store.ts';
import { HttpError } from '../src/validation.ts';
import { assert } from './expected-v3.ts';

class MemoryCodespaces implements CodespaceStore {
  private readonly items = new Map<string, Codespace>();

  async list(): Promise<Codespace[]> {
    return [...this.items.values()];
  }

  async get(id: string): Promise<Codespace> {
    const item = this.items.get(id);
    if (!item) throw new HttpError(404, 'Codespace not found.');
    return item;
  }

  async create(input: CodespaceCreate): Promise<Codespace> {
    const now = new Date().toISOString();
    const item: Codespace = { ...input, createdAt: now, updatedAt: now, lastOpenedAt: null };
    this.items.set(item.id, item);
    return item;
  }

  async update(id: string, patch: CodespacePatch): Promise<Codespace> {
    const item = await this.get(id);
    const updated: Codespace = { ...item, ...patch, updatedAt: new Date().toISOString() };
    this.items.set(id, updated);
    return updated;
  }

  async remove(id: string): Promise<void> {
    this.items.delete(id);
  }
}

type FakeContainer = { id: string; name: string; state: 'running' | 'exited'; port: number };

function fakeDocker() {
  const containers = new Map<string, FakeContainer>();
  const names = new Map<string, string>();
  const runs: string[][] = [];
  let nextPort = 41000;

  const impl: CodespaceDocker = async (args) => {
    runs.push(args);
    const command = args[0];
    if (command === 'image' || command === 'volume') return '';
    if (command === 'ps') {
      return [...containers.values()].map((container) => {
        const state = container.state === 'running' ? 'running' : 'exited';
        const ports = container.state === 'running' ? `127.0.0.1:${container.port}->8080/tcp` : '';
        return `${container.id}|${state}|${ports}`;
      }).join('\n');
    }
    if (command === 'run') {
      const name = args[args.indexOf('--name') + 1]!;
      const id = args.find((arg) => arg.startsWith('forge.codespace='))!.slice('forge.codespace='.length);
      containers.set(id, { id, name, state: 'running', port: nextPort++ });
      names.set(name, id);
      return id;
    }
    const name = args[1]!;
    const id = names.get(name);
    const container = id ? containers.get(id) : undefined;
    if (command === 'port') {
      if (!container) throw new Error('Container not found.');
      return `127.0.0.1:${container.port}\n`;
    }
    if (command === 'start') {
      if (!container) throw new Error('Container not found.');
      container.state = 'running';
      return '';
    }
    if (command === 'stop') {
      if (!container) throw new Error('Container not found.');
      container.state = 'exited';
      return '';
    }
    if (command === 'rm') {
      const target = args[args.length - 1]!;
      const targetId = names.get(target);
      if (targetId) {
        containers.delete(targetId);
        names.delete(target);
      }
      return '';
    }
    throw new Error(`Unexpected Docker command: ${args.join(' ')}`);
  };

  return { impl, runs };
}

function setup(env: NodeJS.ProcessEnv = {}) {
  const store = new MemoryCodespaces();
  const docker = fakeDocker();
  const service = createCodespaceService(store, { IDE_MAX_RUNNING: '1', ...env }, async () => '', {
    docker: docker.impl,
    fetch: (async () => new Response('ok', { status: 200 })) as typeof fetch,
  });
  return { service, docker };
}

function isConflict(error: unknown): boolean {
  return error instanceof HttpError && error.status === 409;
}

test('caps running codespaces and applies container limits', async () => {
  const { service, docker } = setup();
  const first = await service.create({ name: 'One' });
  assert.equal(first.status, 'running');

  const run = docker.runs.find((args) => args[0] === 'run');
  assert.ok(run);
  assert.equal(run[run.indexOf('--memory') + 1], '3g');
  assert.equal(run[run.indexOf('--cpus') + 1], '2');
  assert.equal(run[run.indexOf('--pids-limit') + 1], '512');

  await assert.rejects(service.create({ name: 'Two' }), isConflict);

  await service.stop(first.id);
  const second = await service.create({ name: 'Two' });
  await assert.rejects(service.start(first.id), isConflict);

  await service.stop(second.id);
  const started = await service.start(first.id);
  assert.equal(started.status, 'running');
});

test('open refuses to start a second running codespace', async () => {
  const { service } = setup();
  const first = await service.create({ name: 'One' });
  await service.stop(first.id);
  const second = await service.create({ name: 'Two' });

  await assert.rejects(service.open(first.id), isConflict);

  await service.stop(second.id);
  const opened = await service.open(first.id);
  assert.equal(opened.status, 'running');
});

test('serializes concurrent creates at the cap', async () => {
  const { service } = setup();
  const results = await Promise.allSettled([
    service.create({ name: 'One' }),
    service.create({ name: 'Two' }),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected' && isConflict(result.reason)).length, 1);
});

test('honors IDE_MAX_RUNNING and limit overrides', async () => {
  const { service, docker } = setup({ IDE_MAX_RUNNING: '2', IDE_MEMORY_LIMIT: '4g', IDE_CPU_LIMIT: '1.5', IDE_PIDS_LIMIT: '256' });
  await service.create({ name: 'One' });
  await service.create({ name: 'Two' });
  await assert.rejects(service.create({ name: 'Three' }), isConflict);

  const run = docker.runs.find((args) => args[0] === 'run');
  assert.ok(run);
  assert.equal(run[run.indexOf('--memory') + 1], '4g');
  assert.equal(run[run.indexOf('--cpus') + 1], '1.5');
  assert.equal(run[run.indexOf('--pids-limit') + 1], '256');
});
