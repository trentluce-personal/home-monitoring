import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import {
  MockHttpError,
  bearerAuthorized,
  nonBlankString,
  readJson,
  requestUrl,
  sendJson,
  unauthorized,
} from './shared.mjs';

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

const DEMO_REVISION = 'a7e2966';
const DEMO_ARTIFACT_ID = sha256('offline-demo-artifact');
const DEMO_FIXED_TIME = '2026-12-01T00:00:00.000Z';

const DEV_UNITS = [
  'forge-dev.service',
  'forge-agent-host-dev.service',
  'forge-mcp-dev.service',
  'graph-db-dev-tunnel.service',
  'forge-browser.service',
];

function devUnits(active) {
  return Object.fromEntries(DEV_UNITS.map((unit) => [unit, {
    loadState: 'loaded',
    activeState: active ? 'active' : 'inactive',
    subState: active ? 'running' : 'dead',
  }]));
}

function initialArtifact() {
  const manifest = {
    id: DEMO_ARTIFACT_ID,
    revision: DEMO_REVISION,
    generatedAt: DEMO_FIXED_TIME,
    agentImage: { id: 'forge-agent-runtime:offline-mock' },
    source: 'offline-mock',
  };
  const evidence = {
    status: 'ok',
    artifactId: DEMO_ARTIFACT_ID,
    revision: DEMO_REVISION,
    verifiedAt: '2026-12-01T00:05:00.000Z',
    checks: ['offline-mock'],
  };
  return { id: DEMO_ARTIFACT_ID, revision: DEMO_REVISION, manifest, evidence, verified: true };
}

export function createReleaseMock({ token = 'offline-release-token' } = {}) {
  const artifact = initialArtifact();
  const state = {
    artifacts: new Map([[artifact.id, artifact]]),
    results: new Map(),
    prod: {
      currentUi: artifact.id,
      revision: 'offline-prod-0001',
      status: { ok: true, store: 'neo4j', graph: 'connected', environment: 'prod' },
      lastBackup: {
        path: '/srv/forge-pre-promotion-offline-0001.tar.gz',
        createdAt: DEMO_FIXED_TIME,
        size: 1024,
      },
    },
    dev: {
      artifactId: artifact.id,
      evidenceAt: '2026-12-01T00:05:00.000Z',
      units: devUnits(true),
      app: { ok: true, store: 'neo4j', graph: 'connected', environment: 'dev' },
      checkedAt: DEMO_FIXED_TIME,
    },
    devRunning: true,
    backups: [{
      path: '/srv/forge-pre-promotion-offline-0001.tar.gz',
      createdAt: DEMO_FIXED_TIME,
      size: 1024,
    }],
    calls: [],
  };

  function devFingerprint() {
    return sha256(JSON.stringify({
      artifactId: state.dev.artifactId,
      units: state.dev.units,
      app: state.dev.app,
      running: state.devRunning,
    }));
  }

  function devStatusPayload() {
    return { ok: true, dev: state.dev, fingerprint: devFingerprint() };
  }

  function storeResult(requestId, operation, result) {
    if (typeof requestId !== 'string' || !requestId.trim()) return;
    state.results.set(requestId, {
      requestId,
      operation,
      status: 'succeeded',
      result,
      error: null,
      finishedAt: new Date().toISOString(),
    });
  }

  function touchDev(active) {
    const now = new Date().toISOString();
    state.devRunning = active;
    state.dev.checkedAt = now;
    state.dev.units = devUnits(active);
    state.dev.app = {
      ok: active,
      store: 'neo4j',
      graph: active ? 'connected' : 'disconnected',
      environment: 'dev',
    };
    if (state.dev.artifactId) {
      const current = state.artifacts.get(state.dev.artifactId);
      state.dev.evidenceAt = current?.evidence?.verifiedAt ?? state.dev.evidenceAt;
    }
  }

  function artifactResponse(id) {
    const entry = state.artifacts.get(id);
    if (!entry) throw new MockHttpError(404, 'artifact-not-found', 'Artifact not found.');
    return { ok: true, manifest: entry.manifest, evidence: entry.evidence };
  }

  function statusPayload() {
    const devArtifact = state.dev.artifactId ? state.artifacts.get(state.dev.artifactId) : null;
    return {
      ok: true,
      status: 'ok',
      healthy: true,
      revision: state.prod.revision,
      prod: state.prod,
      dev: {
        currentArtifact: state.dev.artifactId,
        status: state.dev.app.ok ? 'ok' : 'stopped',
        evidence: devArtifact?.evidence ?? null,
      },
      artifacts: [...state.artifacts.values()]
        .map((entry) => ({
          id: entry.id,
          revision: entry.revision,
          createdAt: entry.manifest.generatedAt,
          agentImage: entry.manifest.agentImage?.id ?? null,
        }))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      backups: state.backups,
    };
  }

  function build(revision, requestId) {
    const rev = nonBlankString(revision, 'revision', 200);
    const id = sha256(`offline-build:${rev}`);
    let entry = state.artifacts.get(id);
    if (!entry) {
      entry = {
        id,
        revision: rev,
        manifest: {
          id,
          revision: rev,
          generatedAt: new Date().toISOString(),
          agentImage: { id: 'forge-agent-runtime:offline-mock' },
          source: 'offline-mock',
        },
        evidence: null,
        verified: false,
      };
      state.artifacts.set(id, entry);
    }
    const result = { ok: true, operation: 'build', artifactId: id, revision: rev, manifest: entry.manifest };
    storeResult(requestId, 'build', result);
    return result;
  }

  function deployDev(artifactId, requestId) {
    const id = nonBlankString(artifactId, 'artifactId', 200);
    const entry = state.artifacts.get(id);
    if (!entry) throw new MockHttpError(404, 'artifact-not-found', 'Artifact not found.');
    const evidence = {
      status: 'ok',
      artifactId: id,
      revision: entry.revision,
      verifiedAt: new Date().toISOString(),
      checks: ['offline-mock'],
    };
    entry.evidence = evidence;
    entry.verified = true;
    touchDev(true);
    state.dev.artifactId = id;
    state.dev.evidenceAt = evidence.verifiedAt;
    const result = {
      ok: true,
      operation: 'deploy-dev',
      artifactId: id,
      current: id,
      evidence,
      status: 'ok',
    };
    storeResult(requestId, 'deploy-dev', result);
    return result;
  }

  function promote(artifactId, approvalId, requestId) {
    const id = nonBlankString(artifactId, 'artifactId', 200);
    nonBlankString(approvalId, 'approvalId', 200);
    const entry = state.artifacts.get(id);
    if (!entry) throw new MockHttpError(404, 'artifact-not-found', 'Artifact not found.');
    if (!entry.evidence) throw new MockHttpError(409, 'no-dev-evidence', 'Artifact has no verified dev evidence.');
    const backup = `/srv/forge-pre-promotion-${Date.now()}.tar.gz`;
    state.prod = {
      ...state.prod,
      currentUi: id,
      revision: entry.revision,
      status: { ok: true, store: 'neo4j', graph: 'connected', environment: 'prod' },
    };
    state.backups = [{ path: backup, createdAt: new Date().toISOString(), size: 1024 }, ...state.backups].slice(0, 10);
    const result = {
      ok: true,
      operation: 'promote',
      artifactId: id,
      uiId: id,
      backup,
      status: 'ok',
      verified: true,
    };
    storeResult(requestId, 'promote', result);
    return result;
  }

  function rollback(backup, approvalId, requestId) {
    const name = nonBlankString(backup, 'backup', 1000);
    nonBlankString(approvalId, 'approvalId', 200);
    state.prod = {
      ...state.prod,
      status: { ok: true, store: 'neo4j', graph: 'connected', environment: 'prod' },
    };
    const result = {
      ok: true,
      operation: 'rollback',
      backup: name,
      restored: state.prod.currentUi ?? DEMO_ARTIFACT_ID,
      status: 'ok',
    };
    storeResult(requestId, 'rollback', result);
    return result;
  }

  function devAction(operation, approvalId, requestId) {
    nonBlankString(approvalId, 'approvalId', 200);
    if (operation === 'dev-up' || operation === 'dev-refresh') touchDev(true);
    else touchDev(false);
    if (operation === 'dev-refresh' && state.dev.artifactId) {
      state.dev.evidenceAt = new Date().toISOString();
    }
    const payload = devStatusPayload();
    const result = { ...payload, ok: true, operation, action: operation };
    storeResult(requestId, operation, result);
    return result;
  }

  function errorBody(operation, code, message) {
    return { ok: false, operation, error: { code, message } };
  }

  const server = createServer(async (request, response) => {
    const url = requestUrl(request);
    const path = url.pathname;
    const method = request.method ?? 'GET';
    let operation = 'request';
    try {
      if (path === '/healthz') {
        if (method !== 'GET') throw new MockHttpError(405, 'method-not-allowed', 'Method not allowed.');
        sendJson(response, 200, { ok: true, service: 'forge-release-offline-mock' });
        return;
      }
      if (!bearerAuthorized(request, token)) {
        unauthorized(response);
        return;
      }
      if (path === '/status' && method === 'GET') {
        operation = 'status';
        sendJson(response, 200, statusPayload());
        return;
      }
      if (path === '/dev-status' && method === 'GET') {
        operation = 'dev-status';
        sendJson(response, 200, devStatusPayload());
        return;
      }
      if (path === '/api/internal/secrets/shared' && method === 'GET') {
        operation = 'shared-secrets';
        sendJson(response, 200, {
          environment: {
            id: 'offline-forge-environment',
            name: 'Forge',
            description: 'Offline mock environment',
            createdAt: DEMO_FIXED_TIME,
            updatedAt: DEMO_FIXED_TIME,
          },
          secrets: [],
        });
        return;
      }
      const artifactMatch = /^\/artifacts\/([^/]+)$/.exec(path);
      if (artifactMatch && method === 'GET') {
        operation = 'artifact';
        sendJson(response, 200, artifactResponse(decodeURIComponent(artifactMatch[1])));
        return;
      }
      const resultMatch = /^\/results\/([^/]+)$/.exec(path);
      if (resultMatch && method === 'GET') {
        operation = 'result';
        const id = decodeURIComponent(resultMatch[1]);
        const stored = state.results.get(id);
        if (!stored) throw new MockHttpError(404, 'result-not-found', 'Result not found.');
        sendJson(response, 200, stored);
        return;
      }
      if (path === '/build' && method === 'POST') {
        operation = 'build';
        const body = await readJson(request);
        sendJson(response, 200, build(body.revision, body.requestId));
        return;
      }
      if (path === '/deploy-dev' && method === 'POST') {
        operation = 'deploy-dev';
        const body = await readJson(request);
        sendJson(response, 200, deployDev(body.artifactId, body.requestId));
        return;
      }
      if (path === '/promote' && method === 'POST') {
        operation = 'promote';
        const body = await readJson(request);
        sendJson(response, 200, promote(body.artifactId, body.approvalId, body.requestId));
        return;
      }
      if (path === '/rollback' && method === 'POST') {
        operation = 'rollback';
        const body = await readJson(request);
        sendJson(response, 200, rollback(body.backup, body.approvalId, body.requestId));
        return;
      }
      const devMatch = /^\/dev-(up|down|refresh)$/.exec(path);
      if (devMatch && method === 'POST') {
        operation = `dev-${devMatch[1]}`;
        const body = await readJson(request);
        sendJson(response, 200, devAction(operation, body.approvalId, body.requestId));
        return;
      }
      throw new MockHttpError(404, 'not-found', 'Not found.');
    } catch (error) {
      if (error instanceof MockHttpError) {
        sendJson(response, error.status, errorBody(operation, error.code, error.message));
        return;
      }
      console.error('offline release mock failed:', error instanceof Error ? error.message : String(error));
      sendJson(response, 500, errorBody(operation, 'internal', 'Internal server error.'));
    }
  });

  return { server, state, demoArtifactId: DEMO_ARTIFACT_ID };
}
