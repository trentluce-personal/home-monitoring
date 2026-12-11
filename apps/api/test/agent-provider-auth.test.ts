import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentProviderAuth } from '../src/server.ts';

interface FakeSecret {
  id: string;
  key: string;
  value: string;
}

function secretsReader(environments: Array<{ id: string; name: string; secrets: FakeSecret[] }>) {
  return {
    async environments() {
      return environments.map(({ id, name }) => ({ id, name }));
    },
    async secrets(environmentId: string) {
      const environment = environments.find(item => item.id === environmentId);
      return (environment?.secrets ?? []).map(({ id, key }) => ({ id, key }));
    },
    async revealSecret(secretId: string) {
      for (const environment of environments) {
        const secret = environment.secrets.find(item => item.id === secretId);
        if (secret) return { value: secret.value };
      }
      throw new Error('secret not found');
    },
  };
}

test('maps DEEP_INFRA_API_KEY from the Forge environment to deepinfra', async () => {
  const source = createAgentProviderAuth(secretsReader([
    {
      id: 'forge-id',
      name: 'Forge',
      secrets: [{ id: 'deepinfra-id', key: 'DEEP_INFRA_API_KEY', value: 'provider-key' }],
    },
  ]));
  assert.deepEqual(await source(), { providerId: 'deepinfra', apiKey: 'provider-key' });
});

test('returns null when DEEP_INFRA_API_KEY is missing', async () => {
  const source = createAgentProviderAuth(secretsReader([
    { id: 'forge-id', name: 'Forge', secrets: [{ id: 'other-id', key: 'GITHUB_TOKEN', value: 'token' }] },
  ]));
  assert.equal(await source(), null);
});

test('returns null when the Forge environment is missing', async () => {
  const source = createAgentProviderAuth(secretsReader([
    { id: 'infra-id', name: 'infra/prod', secrets: [{ id: 'deepinfra-id', key: 'DEEP_INFRA_API_KEY', value: 'key' }] },
  ]));
  assert.equal(await source(), null);
});

test('returns null without a secrets service', async () => {
  const source = createAgentProviderAuth(undefined);
  assert.equal(await source(), null);
});

test('returns null when the secrets service throws', async () => {
  const source = createAgentProviderAuth({
    async environments() {
      throw new Error('secrets unavailable');
    },
    async secrets() {
      return [];
    },
    async revealSecret() {
      return { value: '' };
    },
  });
  assert.equal(await source(), null);
});
