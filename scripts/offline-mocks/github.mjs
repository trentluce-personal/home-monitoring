import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import {
  MockHttpError,
  bearerAuthorized,
  readForm,
  requestUrl,
  safeDecode,
  sendJson,
  sendText,
  unauthorized,
} from './shared.mjs';

const DEMO_LOGIN = 'trentluce-personal';
const DEMO_NAME = 'Offline Demo';
const DEMO_SCOPES = ['repo', 'read:org'];
const DEFAULT_REPOS = [
  { id: 1, name: 'application-workbench', defaultBranch: 'main' },
  { id: 2, name: 'home-monitoring', defaultBranch: 'main' },
  { id: 3, name: 'Graph', defaultBranch: 'main' },
];

function sha(value) {
  return createHash('sha1').update(value).digest('hex');
}

function branchFromRef(ref) {
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null;
}

export function createGitHubMock({
  token = 'offline-github-token',
  clientId = 'offline-mock-client',
  clientSecret = 'offline-mock-secret',
  host = '127.0.0.1',
} = {}) {
  const refs = new Map();
  for (const repo of DEFAULT_REPOS) {
    const map = new Map();
    map.set(repo.defaultBranch, sha(`${repo.name}:${repo.defaultBranch}`));
    map.set('master', sha(`${repo.name}:master`));
    refs.set(`trentluce-personal/${repo.name}`, map);
  }
  const state = {
    refs,
    deviceFlows: new Map(),
    deviceSequence: 0,
    oauthSequence: 0,
  };

  function repoList(request) {
    const authority = request.headers.host || `${host}:13009`;
    return DEFAULT_REPOS.map((repo) => ({
      id: repo.id,
      name: repo.name,
      full_name: `trentluce-personal/${repo.name}`,
      private: true,
      clone_url: `http://${authority}/trentluce-personal/${repo.name}.git`,
      default_branch: repo.defaultBranch,
      updated_at: '2026-12-07T00:00:00.000Z',
      owner: { login: DEMO_LOGIN },
    }));
  }

  function repoRefs(repo) {
    let map = refs.get(repo);
    if (!map) {
      map = new Map();
      refs.set(repo, map);
    }
    return map;
  }

  function refPayload(repo, branch, shaValue) {
    return {
      ref: `refs/heads/${branch}`,
      object: {
        sha: shaValue,
        type: 'commit',
        url: `http://${host}/repos/${repo}/git/commits/${shaValue}`,
      },
    };
  }

  function errorBody(code, message, description = message) {
    return { ok: false, error: { code, message }, error_description: description };
  }

  const server = createServer(async (request, response) => {
    const url = requestUrl(request);
    const path = url.pathname;
    const method = request.method ?? 'GET';
    try {
      if (path === '/healthz' && method === 'GET') {
        sendJson(response, 200, { ok: true, service: 'github-offline-mock' });
        return;
      }
      if (path === '/login/device' && method === 'GET') {
        sendText(
          response,
          200,
          '<!doctype html><html><head><meta charset="utf-8"><title>Offline GitHub device sign-in</title></head><body><h1>Offline GitHub device sign-in</h1><p>The local mock approves device codes automatically. Return to The Forge; no action is required here.</p></body></html>',
          'text/html; charset=utf-8',
        );
        return;
      }
      if (path === '/login/device/code' && method === 'POST') {
        const form = await readForm(request);
        if (form.client_id && clientId && form.client_id !== clientId) {
          throw new MockHttpError(400, 'invalid_client', 'Unknown client_id.');
        }
        state.deviceSequence += 1;
        const deviceCode = `offline-device-code-${state.deviceSequence}`;
        state.deviceFlows.set(deviceCode, { polls: 0 });
        sendJson(response, 200, {
          device_code: deviceCode,
          user_code: `OFFLINE-${state.deviceSequence}`,
          verification_uri: `http://${request.headers.host || `${host}:13009`}/login/device`,
          expires_in: 900,
          interval: 1,
        });
        return;
      }
      if (path === '/login/oauth/access_token' && method === 'POST') {
        const form = await readForm(request);
        if (form.client_secret && clientSecret && form.client_secret !== clientSecret) {
          throw new MockHttpError(401, 'invalid_client', 'Unknown client_secret.');
        }
        if (typeof form.device_code === 'string' && form.device_code) {
          const flow = state.deviceFlows.get(form.device_code);
          if (!flow) {
            sendJson(response, 200, { error: 'expired_token', error_description: 'The device code expired.' });
            return;
          }
          flow.polls += 1;
          if (flow.polls === 1) {
            sendJson(response, 200, {
              error: 'authorization_pending',
              error_description: 'The authorization request is still pending.',
            });
            return;
          }
          state.deviceFlows.delete(form.device_code);
          sendJson(response, 200, {
            access_token: token,
            token_type: 'bearer',
            scope: DEMO_SCOPES.join(','),
          });
          return;
        }
        if (typeof form.code === 'string' && form.code) {
          state.oauthSequence += 1;
          sendJson(response, 200, {
            access_token: token,
            token_type: 'bearer',
            scope: DEMO_SCOPES.join(','),
          });
          return;
        }
        throw new MockHttpError(400, 'invalid_request', 'code or device_code is required.');
      }
      if (path === '/login/oauth/authorize' && method === 'GET') {
        const redirectUri = url.searchParams.get('redirect_uri');
        if (!redirectUri) throw new MockHttpError(400, 'invalid_request', 'redirect_uri is required.');
        state.oauthSequence += 1;
        const target = new URL(redirectUri);
        target.searchParams.set('code', `offline-web-code-${state.oauthSequence}`);
        const stateValue = url.searchParams.get('state');
        if (stateValue) target.searchParams.set('state', stateValue);
        response.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store' });
        response.end();
        return;
      }

      if (!bearerAuthorized(request, token)) {
        unauthorized(response, 'Bad credentials.');
        return;
      }

      if (path === '/user' && method === 'GET') {
        sendJson(
          response,
          200,
          { id: 1, login: DEMO_LOGIN, name: DEMO_NAME, type: 'User' },
          { 'x-oauth-scopes': DEMO_SCOPES.join(', ') },
        );
        return;
      }
      if (path === '/user/repos' && method === 'GET') {
        const perPage = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get('per_page') ?? '100', 10) || 100));
        const page = Math.max(1, Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1);
        const all = repoList(request);
        sendJson(response, 200, all.slice((page - 1) * perPage, page * perPage));
        return;
      }
      const refMatch = /^\/repos\/([^/]+)\/([^/]+)\/git\/ref\/heads\/(.+)$/.exec(path);
      if (refMatch && method === 'GET') {
        const repo = `${safeDecode(refMatch[1])}/${safeDecode(refMatch[2])}`;
        const branch = safeDecode(refMatch[3]);
        const value = repoRefs(repo).get(branch);
        if (!value) throw new MockHttpError(404, 'not-found', 'Not Found');
        sendJson(response, 200, refPayload(repo, branch, value));
        return;
      }
      const refsMatch = /^\/repos\/([^/]+)\/([^/]+)\/git\/refs$/.exec(path);
      if (refsMatch && method === 'POST') {
        const repo = `${safeDecode(refsMatch[1])}/${safeDecode(refsMatch[2])}`;
        const body = await readForm(request);
        if (typeof body.ref !== 'string') throw new MockHttpError(422, 'invalid', 'ref is required.');
        const branch = branchFromRef(body.ref);
        if (!branch) throw new MockHttpError(422, 'invalid', 'ref must start with refs/heads/.');
        const map = repoRefs(repo);
        if (map.has(branch)) throw new MockHttpError(422, 'already-exists', 'Reference already exists');
        const value = typeof body.sha === 'string' && body.sha ? body.sha : sha(`${repo}:${branch}`);
        map.set(branch, value);
        sendJson(response, 201, refPayload(repo, branch, value));
        return;
      }
      const deleteRefMatch = /^\/repos\/([^/]+)\/([^/]+)\/git\/refs\/heads\/(.+)$/.exec(path);
      if (deleteRefMatch && method === 'DELETE') {
        const repo = `${safeDecode(deleteRefMatch[1])}/${safeDecode(deleteRefMatch[2])}`;
        const branch = safeDecode(deleteRefMatch[3]);
        const map = repoRefs(repo);
        if (!map.delete(branch)) throw new MockHttpError(404, 'not-found', 'Not Found');
        response.writeHead(204);
        response.end();
        return;
      }
      if (/^\/repos\/[^/]+\/[^/]+\/commits\/.+\/pulls$/.test(path) && method === 'GET') {
        sendJson(response, 200, []);
        return;
      }
      if (/^\/repos\/[^/]+\/[^/]+\/compare\/.+$/.test(path) && method === 'GET') {
        sendJson(response, 200, { status: 'identical', ahead_by: 0, behind_by: 0, total_commits: 0, commits: [] });
        return;
      }
      throw new MockHttpError(404, 'not-found', 'Not Found');
    } catch (error) {
      if (error instanceof MockHttpError) {
        if (path === '/login/oauth/access_token') {
          sendJson(response, error.status, { error: error.code, error_description: error.message });
        } else if (path.startsWith('/repos/')) {
          sendJson(response, error.status, { message: error.message });
        } else {
          sendJson(response, error.status, errorBody(error.code, error.message));
        }
        return;
      }
      console.error('offline github mock failed:', error instanceof Error ? error.message : String(error));
      sendJson(response, 500, { ok: false, error: { code: 'internal', message: 'Internal server error.' } });
    }
  });

  return { server, state };
}
