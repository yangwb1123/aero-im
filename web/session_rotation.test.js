import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { transform } from 'esbuild';
import { refreshWsAccessToken } from './ws_auth.js';

/**
 * The WebSocket reconnect path and the REST client must never rotate the session
 * independently. `POST /api/auth/refresh` always rotates: the server blacklists
 * the presented refresh token inside the rotation transaction and treats a
 * later re-presentation as a stolen-credential replay, which past a short grace
 * window revokes the whole session family. These cases pin the shared rotation
 * against the production modules (`web/src/api.ts` and `web/ws_auth.js`), not a
 * stand-in.
 */
async function loadSolidApi() {
  const source = await readFile(new URL('./src/api.ts', import.meta.url), 'utf8');
  const compiled = await transform(source, { loader: 'ts', format: 'esm' });
  const url = `data:text/javascript;base64,${globalThis.Buffer.from(compiled.code).toString('base64')}`;
  return import(url);
}

function response(body = {}, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    headers: { get: () => 'application/json' },
    json: async () => body,
  };
}

const expired = (message = 'invalid, expired, or revoked token') => (
  response({ code: 'unauthorized', msg: message }, { ok: false, status: 401 })
);

const storedSession = [
  ['aero_token', 'expired-access'],
  ['aero_refresh', 'refresh-v1'],
  ['aero_pid', 'participant-1'],
];

const rotatedSession = {
  access_token: 'access-v2',
  refresh_token: 'refresh-v2',
  participant: { id: 'participant-1' },
};

function sessionHarness(entries, respond) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousFetch = globalThis.fetch;
  const values = new Map(entries);
  const events = [];
  const requests = [];
  const attempts = new Map();
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      localStorage: {
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => {
          values.set(key, String(value));
          events.push(`setItem ${key}=${String(value)}`);
        },
        removeItem: (key) => {
          values.delete(key);
          events.push(`removeItem ${key}`);
        },
      },
    },
  });
  globalThis.fetch = async (url, init) => {
    const attempt = (attempts.get(String(url)) ?? 0) + 1;
    attempts.set(String(url), attempt);
    requests.push({ url: String(url), init });
    events.push(`${init?.method} ${String(url)}`);
    return respond({ url: String(url), init }, attempt);
  };
  return {
    events,
    values,
    requests,
    count: (url) => requests.filter((request) => request.url === url).length,
    restore() {
      globalThis.fetch = previousFetch;
      if (previousWindow === undefined) delete globalThis.window;
      else Object.defineProperty(globalThis, 'window', previousWindow);
    },
  };
}

test('a reconnect rotation shares the single flight with the REST 401 replay', async () => {
  let releaseRotation;
  const rotationReady = new Promise((resolve) => { releaseRotation = resolve; });
  const harness = sessionHarness(storedSession, (request, attempt) => {
    if (request.url === '/api/auth/refresh') {
      // Latch the rotation so the reconnect and the replay provably overlap.
      return rotationReady.then(() => response(rotatedSession));
    }
    if (attempt === 1) {
      releaseRotation();
      return expired();
    }
    return response([]);
  });

  try {
    const { api, rotatedAccessTokenForReconnect, sessionStorage } = await loadSolidApi();
    const auth = {
      getRefresh: () => sessionStorage.refresh,
      setSession: (access, refresh, participantId) => sessionStorage.set({
        access_token: access,
        refresh_token: refresh,
        participant: { id: participantId },
      }),
    };

    const [rooms, access] = await Promise.all([
      api.listRooms(),
      refreshWsAccessToken(api, auth, {
        me: { id: 'participant-1' },
        rotateShared: rotatedAccessTokenForReconnect,
      }),
    ]);

    assert.deepEqual(rooms, []);
    assert.equal(access, 'access-v2');
    assert.equal(harness.count('/api/auth/refresh'), 1,
      'one rotation serves both the reconnect and the replay');
    assert.deepEqual(harness.events, [
      'GET /api/rooms',
      'POST /api/auth/refresh',
      'setItem aero_token=access-v2',
      'setItem aero_refresh=refresh-v2',
      'setItem aero_pid=participant-1',
      'GET /api/rooms',
    ]);
    const presented = harness.requests
      .filter(({ url }) => url === '/api/auth/refresh')
      .map(({ init }) => JSON.parse(init.body).refresh_token);
    assert.deepEqual(presented, ['refresh-v1'],
      'the blacklisted token is never presented twice');
  } finally {
    harness.restore();
  }
});

test('a reconnect rotation never overwrites an account that switched mid-flight', async () => {
  const harness = sessionHarness(storedSession, (request) => {
    if (request.url === '/api/auth/refresh') {
      harness.values.set('aero_token', 'access-account-b');
      harness.values.set('aero_refresh', 'refresh-account-b');
      harness.values.set('aero_pid', 'participant-2');
      return response(rotatedSession);
    }
    return expired();
  });

  try {
    const { rotatedAccessTokenForReconnect, sessionStorage } = await loadSolidApi();
    const auth = {
      getRefresh: () => sessionStorage.refresh,
      setSession: () => { throw new Error('the switched account must never be written'); },
    };

    await assert.rejects(
      refreshWsAccessToken(neverRotates(), auth, {
        me: { id: 'participant-1' },
        rotateShared: rotatedAccessTokenForReconnect,
      }),
    );
    assert.deepEqual(harness.events, ['POST /api/auth/refresh'],
      'no session write after the account changed');
    assert.equal(harness.values.get('aero_pid'), 'participant-2');
  } finally {
    harness.restore();
  }
});

test('the reconnect path keeps its own rotation when no shared one is offered', async () => {
  const harness = sessionHarness(storedSession, (request) => (
    request.url === '/api/auth/refresh' ? response(rotatedSession) : expired()
  ));

  try {
    const saved = [];
    const auth = {
      getRefresh: () => 'refresh-v1',
      setSession: (...args) => saved.push(args),
    };
    const access = await refreshWsAccessToken(
      { refresh: async () => response(rotatedSession).json() },
      auth,
      { me: { id: 'participant-1' } },
    );
    assert.equal(access, 'access-v2');
    assert.deepEqual(saved, [['access-v2', 'refresh-v2', 'participant-1']]);
    assert.deepEqual(harness.events, [], 'the injected transport is never used');
  } finally {
    harness.restore();
  }
});

/** A transport that must stay unused: the shared rotation owns the request. */
function neverRotates() {
  return { refresh: async () => { throw new Error('the reconnect path must not rotate on its own'); } };
}