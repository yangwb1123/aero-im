import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { transform } from 'esbuild';
import { appendCanvasOperationWithRetry } from './src/canvas_submission.js';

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

test('Solid Canvas API adapter encodes room-scoped requests and bodies', async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousFetch = globalThis.fetch;
  const storage = new Map([['aero_token', 'solid-access-token']]);
  const requests = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage: { getItem: (key) => storage.get(key) ?? null } },
  });
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    return response({ canvas_id: 'canvas /#1', since: 17, ops: [] });
  };

  try {
    const { api } = await loadSolidApi();
    const roomId = 'room / #1';
    const canvasId = 'canvas /#1';
    const blocks = [{ type: 'text', content: 'start' }];
    const clientCreateId = 'd5c9d733-76a3-79c0-bdb7-2497bc4fe779';
    const op = { type: 'set_text', text: 'saved' };
    await api.listCanvases(roomId);
    await api.createCanvas(roomId, { title: 'Launch', blocks, clientCreateId });
    await api.getCanvas(roomId, canvasId);
    await api.listCanvasOps(roomId, canvasId, { since: 17, limit: 23 });
    await api.appendCanvasOp(roomId, canvasId, op, 'client-op-id-1');

    assert.deepEqual(requests.map(({ url, init }) => [init.method, url]), [
      ['GET', '/api/rooms/room%20%2F%20%231/canvases'],
      ['POST', '/api/rooms/room%20%2F%20%231/canvases'],
      ['GET', '/api/rooms/room%20%2F%20%231/canvases/canvas%20%2F%231'],
      ['GET', '/api/rooms/room%20%2F%20%231/canvases/canvas%20%2F%231/ops?since=17&limit=23'],
      ['POST', '/api/rooms/room%20%2F%20%231/canvases/canvas%20%2F%231/ops'],
    ]);
    assert.deepEqual(JSON.parse(requests[1].init.body), {
      title: 'Launch',
      blocks,
      client_create_id: clientCreateId,
    });
    assert.deepEqual(JSON.parse(requests[4].init.body), {
      client_op_id: 'client-op-id-1',
      op,
    });
    assert.equal(requests[4].init.headers.Authorization, 'Bearer solid-access-token');
    assert.ok(requests.every(({ url }) => url.includes('/rooms/')));
  } finally {
    globalThis.fetch = previousFetch;
    if (previousWindow === undefined) delete globalThis.window;
    else Object.defineProperty(globalThis, 'window', previousWindow);
  }
});

test('Solid message recall, deletion, and refresh APIs encode ids and preserve REST methods', async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousFetch = globalThis.fetch;
  const requests = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage: { getItem: (key) => key === 'aero_token' ? 'solid-access-token' : null } },
  });
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    return response({ id: 'message /#1', room_id: 'room-1', recalled_at: null });
  };

  try {
    const { api } = await loadSolidApi();
    await api.getMessage('message /#1');
    await api.recallMessage('message /#1');
    await api.deleteMessage('message /#1');

    assert.deepEqual(requests.map(({ url, init }) => [init.method, url]), [
      ['GET', '/api/messages/message%20%2F%231'],
      ['POST', '/api/messages/message%20%2F%231/recall'],
      ['DELETE', '/api/messages/message%20%2F%231'],
    ]);
    assert.equal(requests[0].init.body, undefined);
    assert.ok(requests.every(({ init }) => init.body === undefined));
    assert.ok(requests.every(({ init }) => init.headers.Authorization === 'Bearer solid-access-token'));
  } finally {
    globalThis.fetch = previousFetch;
    if (previousWindow === undefined) delete globalThis.window;
    else Object.defineProperty(globalThis, 'window', previousWindow);
  }
});

test('Solid message edits send the optimistic version only when available', async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousFetch = globalThis.fetch;
  const requests = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage: { getItem: () => 'solid-access-token' } },
  });
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    return response({ id: 'message-1', room_id: 'room-a', version: 2 });
  };

  try {
    const { api } = await loadSolidApi();
    const blocks = [{ type: 'text', content: 'edited text' }];
    await api.editMessage('message /1', blocks, 7);
    await api.editMessage('message-2', blocks);
    assert.deepEqual(requests.map(({ url, init }) => [init.method, url]), [
      ['PATCH', '/api/messages/message%20%2F1'],
      ['PATCH', '/api/messages/message-2'],
    ]);
    assert.deepEqual(JSON.parse(requests[0].init.body), { blocks, expected_version: 7 });
    assert.deepEqual(JSON.parse(requests[1].init.body), { blocks });
  } finally {
    globalThis.fetch = previousFetch;
    if (previousWindow === undefined) delete globalThis.window;
    else Object.defineProperty(globalThis, 'window', previousWindow);
  }
});

test('Solid reaction APIs preserve the message scope and batch body', async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousFetch = globalThis.fetch;
  const requests = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage: { getItem: () => 'solid-access-token' } },
  });
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    return response({});
  };

  try {
    const { api } = await loadSolidApi();
    await api.toggleReaction('message /#1', '👍');
    await api.reactionsBatch(['message-1', 'message-2']);
    assert.deepEqual(requests.map(({ url, init }) => [init.method, url]), [
      ['POST', '/api/messages/message%20%2F%231/reactions'],
      ['POST', '/api/messages/reactions'],
    ]);
    assert.deepEqual(JSON.parse(requests[0].init.body), { emoji: '👍' });
    assert.deepEqual(JSON.parse(requests[1].init.body), { message_ids: ['message-1', 'message-2'] });
    assert.ok(requests.every(({ init }) => init.headers.Authorization === 'Bearer solid-access-token'));
  } finally {
    globalThis.fetch = previousFetch;
    if (previousWindow === undefined) delete globalThis.window;
    else Object.defineProperty(globalThis, 'window', previousWindow);
  }
});

test('Solid session APIs use access-token auth and send refresh only in the confirmed-request body', async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousFetch = globalThis.fetch;
  const storage = new Map([
    ['aero_token', 'solid-access-token'],
    ['aero_refresh', 'current-refresh-secret'],
  ]);
  const requests = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage: { getItem: (key) => storage.get(key) ?? null } },
  });
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    return response(requests.length === 1 ? [] : { revoked_count: 2 });
  };

  try {
    const { api } = await loadSolidApi();
    await api.listSessions();
    const revokeResult = await api.revokeOtherSessions('current-refresh-secret');

    assert.deepEqual(revokeResult, { revoked_count: 2 });
    assert.deepEqual(requests.map(({ url, init }) => [init.method, url]), [
      ['GET', '/api/auth/sessions'],
      ['POST', '/api/auth/sessions/revoke-others'],
    ]);
    assert.equal(requests[0].init.body, undefined, 'GET must not send a body');
    assert.equal(requests[0].init.headers.Authorization, 'Bearer solid-access-token');
    assert.equal(requests[1].init.headers.Authorization, 'Bearer solid-access-token');
    assert.deepEqual(JSON.parse(requests[1].init.body), {
      current_refresh_token: 'current-refresh-secret',
    });
    assert.ok(requests.every(({ url, init }) => (
      !url.includes('current-refresh-secret')
      && !String(init.headers.Authorization ?? '').includes('current-refresh-secret')
    )));
  } finally {
    globalThis.fetch = previousFetch;
    if (previousWindow === undefined) delete globalThis.window;
    else Object.defineProperty(globalThis, 'window', previousWindow);
  }
});

test('Solid session API preserves ApiError details for an unauthorized response', async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousFetch = globalThis.fetch;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage: { getItem: () => 'solid-access-token' } },
  });
  globalThis.fetch = async () => response({ msg: 'not authorized' }, { ok: false, status: 401 });

  try {
    const { ApiError, api } = await loadSolidApi();
    await assert.rejects(api.listSessions(), (error) => (
      error instanceof ApiError && error.status === 401 && error.message === 'not authorized'
    ));
  } finally {
    globalThis.fetch = previousFetch;
    if (previousWindow === undefined) delete globalThis.window;
    else Object.defineProperty(globalThis, 'window', previousWindow);
  }
});

// --- REST 401 refresh-and-retry -------------------------------------------------
//
// The server rotates the refresh token on every use and expires access tokens
// after an hour, so an idle tab must recover from a 401 exactly once: one
// rotation, one replay, and the rotated triple persisted *before* the replay
// (the presented token is already blacklisted server-side, and re-presenting it
// is a stolen-credential replay that revokes the whole session family).

/** Map-backed localStorage + fetch stub sharing one ordered event log. */
function apiHarness(initial, respond) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousFetch = globalThis.fetch;
  const values = new Map(initial);
  const attempts = new Map();
  const events = [];
  const requests = [];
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
    requests.push({ url: String(url), init, method: init?.method, attempt });
    events.push(`${init?.method} ${String(url)}`);
    return respond({ url: String(url), init, attempt }, attempt);
  };
  return {
    requests,
    events,
    values,
    /** How many times `url` was requested. */
    count: (url) => requests.filter((request) => request.url === url).length,
    paths: () => requests.map(({ method, url }) => [method, url]),
    bodies: () => requests.map(({ init }) => init?.body),
    restore() {
      globalThis.fetch = previousFetch;
      if (previousWindow === undefined) delete globalThis.window;
      else Object.defineProperty(globalThis, 'window', previousWindow);
    },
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

/** One rotation, then the retry succeeds with `body`. */
const rotating = (body) => (request, attempt) => (
  request.url === '/api/auth/refresh'
    ? response(rotatedSession)
    : (attempt > 1 ? response(body) : expired())
);

test('a 401 rotates the session once and replays the original request', async () => {
  const harness = apiHarness(storedSession, rotating([{ id: 'room-1' }]));

  try {
    const { api } = await loadSolidApi();
    assert.deepEqual(await api.listRooms(), [{ id: 'room-1' }]);
    assert.deepEqual(harness.paths(), [
      ['GET', '/api/rooms'],
      ['POST', '/api/auth/refresh'],
      ['GET', '/api/rooms'],
    ]);
    const [first, refresh, replay] = harness.requests;
    assert.equal(first.init.headers.Authorization, 'Bearer expired-access');
    assert.deepEqual(JSON.parse(refresh.init.body), { refresh_token: 'refresh-v1' });
    assert.equal(refresh.init.headers.Authorization, undefined, 'refresh sends no bearer token');
    assert.equal(replay.init.headers.Authorization, 'Bearer access-v2');
    const wire = harness.requests
      .map(({ url, init }) => `${url} ${init?.headers?.Authorization ?? ''}`).join(' ');
    assert.ok(!wire.includes('refresh-v1') && !wire.includes('refresh-v2'),
      'no refresh token ever reaches a URL or an Authorization header');
  } finally {
    harness.restore();
  }
});

test('a replayed body-carrying request keeps its method, path and body', async () => {
  const harness = apiHarness(
    storedSession,
    rotating({ message_id: 'message-1', emoji: '👍', op: 'add' }),
  );

  try {
    const { api } = await loadSolidApi();
    assert.deepEqual(await api.toggleReaction('message-1', '👍'), {
      message_id: 'message-1',
      emoji: '👍',
      op: 'add',
    });
    assert.deepEqual(harness.paths(), [
      ['POST', '/api/messages/message-1/reactions'],
      ['POST', '/api/auth/refresh'],
      ['POST', '/api/messages/message-1/reactions'],
    ]);
    assert.deepEqual(JSON.parse(harness.bodies()[0]), { emoji: '👍' });
    assert.deepEqual(JSON.parse(harness.bodies()[2]), { emoji: '👍' });
  } finally {
    harness.restore();
  }
});

test('concurrent 401s share a single in-flight rotation', async () => {
  const firstAttempts = new Set();
  const paths = ['/api/rooms', '/api/rooms/room-1/messages?limit=100', '/api/auth/sessions'];
  let releaseRotation;
  const rotationReady = new Promise((resolve) => { releaseRotation = resolve; });
  const harness = apiHarness(storedSession, (request, attempt) => {
    if (request.url === '/api/auth/refresh') {
      // Latch the rotation until all three first attempts have 401'd, so the
      // in-flight window provably covers every caller.
      return rotationReady.then(() => response(rotatedSession));
    }
    if (attempt === 1) {
      firstAttempts.add(request.url);
      if (firstAttempts.size === paths.length) releaseRotation();
      return expired();
    }
    return response([]);
  });

  try {
    const { api } = await loadSolidApi();
    assert.equal((await Promise.all([
      api.listRooms(),
      api.listMessages('room-1'),
      api.listSessions(),
    ])).length, 3);
    assert.equal(harness.count('/api/auth/refresh'), 1, 'one rotation for three concurrent 401s');
    for (const path of paths) {
      assert.equal(harness.count(path), 2, `${path} is attempted once and replayed once`);
    }
    const replays = harness.requests.filter((r) => r.init?.headers?.Authorization === 'Bearer access-v2');
    assert.equal(replays.length, 3, 'every replay carries the rotated access token');
  } finally {
    harness.restore();
  }
});

test('the rotated triple is persisted before the replay is issued', async () => {
  const harness = apiHarness(storedSession, rotating([]));

  try {
    const { api } = await loadSolidApi();
    await api.listRooms();
    assert.deepEqual(harness.events, [
      'GET /api/rooms',
      'POST /api/auth/refresh',
      'setItem aero_token=access-v2',
      'setItem aero_refresh=refresh-v2',
      'setItem aero_pid=participant-1',
      'GET /api/rooms',
    ]);
  } finally {
    harness.restore();
  }
});

test('a 401 without a stored refresh token never calls refresh', async () => {
  const harness = apiHarness([['aero_token', 'expired-access']], () => expired());

  try {
    const { ApiError, api } = await loadSolidApi();
    await assert.rejects(api.listRooms(), (error) => (
      error instanceof ApiError
      && error.status === 401
      && error.message === 'invalid, expired, or revoked token'
    ));
    assert.deepEqual(harness.events, ['GET /api/rooms'], 'nothing is written to storage');
  } finally {
    harness.restore();
  }
});

test('only 401 recovers: 403, 404 and network failures propagate untouched', async () => {
  for (const [label, respond, status] of [
    ['403', () => response({ msg: 'forbidden' }, { ok: false, status: 403 }), 403],
    ['404', () => response({ msg: 'not found' }, { ok: false, status: 404 }), 404],
    ['network', () => { throw new Error('fetch failed'); }, 0],
  ]) {
    const harness = apiHarness(storedSession, respond);
    try {
      const { ApiError, api } = await loadSolidApi();
      await assert.rejects(
        api.listRooms(),
        (error) => error instanceof ApiError && error.status === status,
      );
      assert.deepEqual(harness.events, ['GET /api/rooms'],
        `${label} must neither refresh nor write storage`);
    } finally {
      harness.restore();
    }
  }
});

test('a failed rotation surfaces the original 401 and attempts rotation once', async () => {
  const harness = apiHarness(storedSession, (request) => (
    request.url === '/api/auth/refresh' ? expired('refresh token revoked') : expired()
  ));

  try {
    const { ApiError, api } = await loadSolidApi();
    await assert.rejects(api.listRooms(), (error) => (
      error instanceof ApiError
      && error.status === 401
      && error.message === 'invalid, expired, or revoked token'
    ));
    assert.deepEqual(harness.events, [
      'GET /api/rooms',
      'POST /api/auth/refresh',
    ], 'one rotation attempt, no loop, no storage write');
  } finally {
    harness.restore();
  }
});

test('an unusable rotation response is a rotation failure, not a partial write', async () => {
  for (const body of [
    { access_token: 'access-v2', participant: { id: 'participant-1' } },
    { access_token: '', refresh_token: 'refresh-v2', participant: { id: 'participant-1' } },
    { access_token: 'access-v2', refresh_token: 'refresh-v2', participant: { id: 'other-account' } },
  ]) {
    const harness = apiHarness(storedSession, (request) => (
      request.url === '/api/auth/refresh' ? response(body) : expired()
    ));
    try {
      const { ApiError, api } = await loadSolidApi();
      await assert.rejects(
        api.listRooms(),
        (error) => error instanceof ApiError && error.status === 401,
      );
      assert.deepEqual(harness.events, ['GET /api/rooms', 'POST /api/auth/refresh'],
        `rejected rotation: ${JSON.stringify(body)}`);
    } finally {
      harness.restore();
    }
  }
});

test('a replayed revoke-others names the still-active session', async () => {
  const harness = apiHarness(storedSession, (request, attempt) => {
    if (request.url === '/api/auth/refresh') return response(rotatedSession);
    if (request.url !== '/api/auth/sessions/revoke-others') return response({});
    return attempt > 1 ? response({ revoked_count: 2 }) : expired('current refresh session is not active');
  });

  try {
    const { api } = await loadSolidApi();
    assert.deepEqual(await api.revokeOtherSessions('refresh-v1'), { revoked_count: 2 });
    assert.deepEqual(JSON.parse(harness.bodies()[0]), { current_refresh_token: 'refresh-v1' });
    assert.deepEqual(JSON.parse(harness.bodies()[2]), { current_refresh_token: 'refresh-v2' },
      'the replay must not re-present the blacklisted token');
  } finally {
    harness.restore();
  }
});

test('a rotation response for a switched account is discarded', async () => {
  // Mirror of the WebSocket regression in `web/ws.test.js`: storage changes
  // accounts while the rotation is in flight, so the late response — still
  // carrying the previous account — must never be written back over it.
  const harness = apiHarness(storedSession, (request) => {
    if (request.url === '/api/auth/refresh') {
      harness.values.set('aero_token', 'access-account-b');
      harness.values.set('aero_refresh', 'refresh-account-b');
      harness.values.set('aero_pid', 'participant-2');
      return response(rotatedSession);
    }
    return expired();
  });

  try {
    const { ApiError, api } = await loadSolidApi();
    await assert.rejects(api.listRooms(), (error) => (
      error instanceof ApiError
      && error.status === 401
      && error.message === 'invalid, expired, or revoked token'
    ));
    assert.deepEqual(harness.events, [
      'GET /api/rooms',
      'POST /api/auth/refresh',
    ], 'no replay and no storage write once the account changed');
    assert.deepEqual(
      [harness.values.get('aero_token'), harness.values.get('aero_refresh'), harness.values.get('aero_pid')],
      ['access-account-b', 'refresh-account-b', 'participant-2'],
      "the new account's session survives the stale rotation",
    );
  } finally {
    harness.restore();
  }
});

test('a logout during an in-flight rotation is honored', async () => {
  const harness = apiHarness(storedSession, (request) => {
    if (request.url === '/api/auth/refresh') {
      // The user signed out (this tab or another one) while the rotation ran.
      for (const key of ['aero_token', 'aero_refresh', 'aero_pid']) {
        harness.values.delete(key);
      }
      return response(rotatedSession);
    }
    return expired();
  });

  try {
    const { ApiError, api } = await loadSolidApi();
    await assert.rejects(api.listRooms(), (error) => (
      error instanceof ApiError && error.status === 401
    ));
    assert.deepEqual(harness.events, ['GET /api/rooms', 'POST /api/auth/refresh'],
      'the logout is not reversed by a late rotation response');
    assert.equal(harness.values.has('aero_token'), false, 'no credential is resurrected');
    assert.equal(harness.values.has('aero_refresh'), false);
    assert.equal(harness.values.has('aero_pid'), false);
  } finally {
    harness.restore();
  }
});

test('rotation rewrites only the session keys, never the delivery-cursor ledger', async () => {
  const cursorKey = 'aero_delivery_cursors_v1:participant-1';
  const ledger = '{"version":2,"rooms":{}}';
  const harness = apiHarness([...storedSession, [cursorKey, ledger]], rotating([]));

  try {
    const { api } = await loadSolidApi();
    await api.listRooms();
    assert.deepEqual(harness.events.filter((event) => event.startsWith('setItem')), [
      'setItem aero_token=access-v2',
      'setItem aero_refresh=refresh-v2',
      'setItem aero_pid=participant-1',
    ]);
    assert.equal(harness.values.get(cursorKey), ledger);
  } finally {
    harness.restore();
  }
});

test('a handler-level 401 rotates once, replays once, then surfaces', async () => {
  const harness = apiHarness(storedSession, (request) => (
    request.url === '/api/auth/refresh' ? response(rotatedSession) : expired('interactive session required')
  ));

  try {
    const { ApiError, api } = await loadSolidApi();
    await assert.rejects(api.createRoom('group', 'Ops'), (error) => (
      error instanceof ApiError
      && error.status === 401
      && error.message === 'interactive session required'
    ));
    assert.deepEqual(harness.paths(), [
      ['POST', '/api/rooms'],
      ['POST', '/api/auth/refresh'],
      ['POST', '/api/rooms'],
    ], 'a second 401 after the replay is surfaced, never retried again');
  } finally {
    harness.restore();
  }
});

test('uncertain Solid Canvas append retries the same logical operation id', async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousFetch = globalThis.fetch;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage: { getItem: () => 'token' } },
  });
  const attempts = [];
  globalThis.fetch = async (_url, init) => {
    attempts.push(JSON.parse(init.body));
    if (attempts.length === 1) throw new Error('response lost after commit');
    return response({
      id: 'persisted-op',
      canvas_id: 'canvas-1',
      seq: 1,
      author_id: 'participant-1',
      op: { type: 'set_text', text: 'same operation' },
    });
  };

  try {
    const { api } = await loadSolidApi();
    const op = { type: 'set_text', text: 'same operation' };
    const submitted = await appendCanvasOperationWithRetry(api, 'room-1', 'canvas-1', op);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].client_op_id, attempts[1].client_op_id);
    assert.equal(attempts[0].client_op_id, submitted.clientOpId);
    assert.deepEqual(attempts[0].op, op);
    assert.deepEqual(attempts[1].op, op);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousWindow === undefined) delete globalThis.window;
    else Object.defineProperty(globalThis, 'window', previousWindow);
  }
});
