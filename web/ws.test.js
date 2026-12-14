import test from 'node:test';
import assert from 'node:assert/strict';

import { accessTokenNeedsRefresh, reconnectDelay, WsClient } from './ws.js';
import { refreshWsAccessToken } from './ws_auth.js';

function jwtWithExpiry(exp) {
  const encode = (value) => globalThis.btoa(JSON.stringify(value))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  return `${encode({ alg: 'none' })}.${encode({ exp })}.signature`;
}

test('server-away close reconnects promptly while failures retain bounded backoff', () => {
  assert.equal(reconnectDelay(0, 1001), 100);
  assert.equal(reconnectDelay(0, 1006), 1000);
  assert.equal(reconnectDelay(3, 1006), 8000);
  assert.equal(reconnectDelay(99, 1006), 30000);
});

test('JWT expiry is used only as a refresh timing hint', () => {
  const now = 2_000_000_000_000;
  assert.equal(accessTokenNeedsRefresh(jwtWithExpiry((now - 1000) / 1000), now), true);
  assert.equal(accessTokenNeedsRefresh(jwtWithExpiry((now + 60_000) / 1000), now), false);
  assert.equal(accessTokenNeedsRefresh('opaque-access-token', now), false);
});

test('an expired token is refreshed before a WebSocket reconnect', async () => {
  const previousWebSocket = globalThis.WebSocket;
  const previousLocation = globalThis.location;
  const previousSetTimeout = globalThis.setTimeout;
  const previousClearTimeout = globalThis.clearTimeout;
  const sockets = [];
  const timers = new Map();
  let nextTimer = 1;
  class FakeSocket {
    static OPEN = 1;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.handlers = new Map();
      sockets.push(this);
    }
    addEventListener(event, fn) { this.handlers.set(event, fn); }
    emit(event, payload = {}) { return this.handlers.get(event)?.(payload); }
    send() {}
    close() {}
  }
  globalThis.WebSocket = FakeSocket;
  globalThis.location = { protocol: 'https:', host: 'example.test' };
  globalThis.setTimeout = (fn, delay) => {
    const id = nextTimer++;
    timers.set(id, { fn, delay });
    return id;
  };
  globalThis.clearTimeout = (id) => timers.delete(id);

  try {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const initialToken = jwtWithExpiry(nowSeconds + 3600);
    const expiredToken = jwtWithExpiry(nowSeconds - 60);
    const refreshedToken = jwtWithExpiry(nowSeconds + 7200);
    let refreshes = 0;
    const client = new WsClient();
    client.connect(initialToken, 'participant-a', {
      refreshAccessToken: async () => {
        refreshes += 1;
        return refreshedToken;
      },
    });
    assert.equal(new URL(sockets[0].url).searchParams.get('token'), initialToken);
    assert.equal(new URL(sockets[0].url).searchParams.has('direct_call'), false);
    assert.equal(new URL(sockets[0].url).searchParams.has('group_call'), false);

    // Model the server's expiry-driven close without waiting an hour.
    client.token = expiredToken;
    sockets[0].emit('close', { code: 1006 });
    assert.equal(timers.size, 1);
    const [[timerId, timer]] = timers;
    timers.delete(timerId);
    await timer.fn();

    assert.equal(refreshes, 1);
    assert.equal(sockets.length, 2);
    assert.equal(new URL(sockets[1].url).searchParams.get('token'), refreshedToken);
    assert.equal(new URL(sockets[1].url).searchParams.has('direct_call'), false);
    assert.equal(new URL(sockets[1].url).searchParams.has('group_call'), false);
    assert.ok(!sockets[1].url.includes(encodeURIComponent(expiredToken)));
    client.close();
  } finally {
    if (previousWebSocket === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = previousWebSocket;
    if (previousLocation === undefined) delete globalThis.location;
    else globalThis.location = previousLocation;
    globalThis.setTimeout = previousSetTimeout;
    globalThis.clearTimeout = previousClearTimeout;
  }
});

test('refresh failure stops expired-token reconnects', async () => {
  const previousWebSocket = globalThis.WebSocket;
  const previousLocation = globalThis.location;
  const sockets = [];
  class FakeSocket {
    static OPEN = 1;
    constructor(url) { this.url = url; sockets.push(this); }
    addEventListener() {}
    close() {}
  }
  globalThis.WebSocket = FakeSocket;
  globalThis.location = { protocol: 'https:', host: 'example.test' };
  try {
    const expiredToken = jwtWithExpiry(Math.floor(Date.now() / 1000) - 60);
    const client = new WsClient();
    let authExpired = 0;
    client.on('auth_expired', () => { authExpired += 1; });
    client.connect(expiredToken, 'participant-a', {
      refreshAccessToken: async () => { throw new Error('refresh rejected'); },
    });
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(sockets.length, 0, 'expired bearer must never reach the WS URL');
    assert.equal(authExpired, 1);
    assert.equal(client.closedByUser, true);
    assert.equal(client._reconnectTimer, null);
  } finally {
    if (previousWebSocket === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = previousWebSocket;
    if (previousLocation === undefined) delete globalThis.location;
    else globalThis.location = previousLocation;
  }
});

test('the SPA refresh adapter persists a rotated session', async () => {
  const saved = [];
  const auth = {
    getRefresh: () => 'refresh-old',
    setSession: (...args) => saved.push(args),
  };
  const api = {
    refresh: async (token) => {
      assert.equal(token, 'refresh-old');
      return {
        access_token: 'access-new',
        refresh_token: 'refresh-new',
        participant: { id: 'participant-a' },
      };
    },
  };

  const access = await refreshWsAccessToken(api, auth, { me: { id: 'participant-a' } });
  assert.equal(access, 'access-new');
  assert.deepEqual(saved, [['access-new', 'refresh-new', 'participant-a']]);
});

test('the SPA refresh adapter cannot overwrite a switched account', async () => {
  let currentRefresh = 'refresh-old';
  let writes = 0;
  const auth = {
    getRefresh: () => currentRefresh,
    setSession: () => { writes += 1; },
  };
  const state = { me: { id: 'participant-a' } };
  const api = {
    refresh: async () => {
      currentRefresh = 'refresh-account-b';
      state.me = { id: 'participant-b' };
      return {
        access_token: 'stale-access-a',
        refresh_token: 'stale-refresh-a',
        participant: { id: 'participant-a' },
      };
    },
  };

  await assert.rejects(
    refreshWsAccessToken(api, auth, state),
    /refresh session changed/,
  );
  assert.equal(writes, 0);
});

test('message sends carry the caller-provided correlation id', () => {
  const previousWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = { OPEN: 1 };
  try {
    const frames = [];
    const client = new WsClient();
    client.ws = { readyState: 1, send: (raw) => frames.push(JSON.parse(raw)) };

    assert.equal(client.sendMessage(
      'room-1',
      [{ type: 'text', content: 'hello' }],
      null,
      '6f1c7051-dfb2-42ce-839a-38ff827a8abc',
    ), true);
    assert.equal(
      frames[0].client_message_id,
      '6f1c7051-dfb2-42ce-839a-38ff827a8abc',
    );
  } finally {
    if (previousWebSocket === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = previousWebSocket;
  }
});

test('recallMessage sends a recall_message frame with the message id', () => {
  const previousWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = { OPEN: 1 };
  try {
    const frames = [];
    const client = new WsClient();
    client.ws = { readyState: 1, send: (raw) => frames.push(JSON.parse(raw)) };

    assert.equal(client.recallMessage('msg-recall-1'), true);
    assert.deepEqual(frames, [{ type: 'recall_message', id: 'msg-recall-1' }]);
  } finally {
    if (previousWebSocket === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = previousWebSocket;
  }
});

test('mutation frames never advance the legacy backfill cursor', () => {
  // Hygiene (async-reviewer #7): a `recalled` frame — even one the app applies
  // — must NOT advance the legacy `?since=` cursor. That cursor only gates the
  // NEW-message backfill; mutations (edited/deleted/recalled) converge via
  // `changes_since`, and advancing the cursor on them could skip a
  // not-yet-fetched create for the rest of the session.
  const previousWebSocket = globalThis.WebSocket;
  const previousLocation = globalThis.location;
  const sockets = [];
  class FakeSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = 0;
      this.handlers = new Map();
      sockets.push(this);
    }
    addEventListener(event, fn) { this.handlers.set(event, fn); }
    emit(event, payload = {}) { this.handlers.get(event)?.(payload); }
    send() {}
    close() {}
  }
  globalThis.WebSocket = FakeSocket;
  globalThis.location = { protocol: 'https:', host: 'example.test' };
  let client = null;
  try {
    const applied = [];
    client = new WsClient();
    client.on('msg:recalled', (frame) => {
      applied.push(frame.message.id);
      return true;
    });
    client.connect('access-token', 'participant-a');
    const socket = sockets[0];
    socket.readyState = FakeSocket.OPEN;
    socket.emit('open');

    // Recalled frame for a message the client never held: applied by the
    // handler, but the cursor must not move.
    socket.emit('message', {
      data: JSON.stringify({
        type: 'recalled',
        message: { id: 'unknown-msg', room_id: 'room-a' },
      }),
    });
    assert.deepEqual(applied, ['unknown-msg']);
    assert.equal(client._lastSeen, null, 'recalled frame must not move the cursor');

    // An applied recall of a held message: still no cursor movement.
    socket.emit('message', {
      data: JSON.stringify({
        type: 'recalled',
        message: { id: 'held-msg-1', room_id: 'room-a' },
      }),
    });
    assert.deepEqual(applied, ['unknown-msg', 'held-msg-1']);
    assert.equal(client._lastSeen, null);

    // Ordinary room-message frames keep advancing it (legacy contract).
    socket.emit('message', {
      data: JSON.stringify({
        type: 'message',
        message: { id: 'msg-9', room_id: 'room-a' },
      }),
    });
    assert.equal(client._lastSeen, 'msg-9');
  } finally {
    client?.close();
    if (previousWebSocket === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = previousWebSocket;
    if (previousLocation === undefined) delete globalThis.location;
    else globalThis.location = previousLocation;
  }
});

test('capabilities become visible only when welcome arrives', () => {
  const previousWebSocket = globalThis.WebSocket;
  const previousLocation = globalThis.location;
  const sockets = [];
  class FakeSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = 0;
      this.handlers = new Map();
      sockets.push(this);
    }
    addEventListener(event, fn) { this.handlers.set(event, fn); }
    emit(event, payload = {}) { this.handlers.get(event)?.(payload); }
    send() {}
    close() {}
  }
  globalThis.WebSocket = FakeSocket;
  globalThis.location = { protocol: 'https:', host: 'example.test' };
  try {
    const client = new WsClient();
    const observed = [];
    client.on('msg:welcome', () => observed.push(client.supports('message_ack_v1')));
    client.connect('access-token', 'p1');
    sockets[0].readyState = FakeSocket.OPEN;
    sockets[0].emit('open');
    assert.equal(client.supports('message_ack_v1'), false);
    sockets[0].emit('message', {
      data: JSON.stringify({
        type: 'welcome',
        participant: 'p1',
        capabilities: ['message_ack_v1', 'delivery_cursor_v2'],
      }),
    });
    assert.equal(client.supports('message_ack_v1'), true);
    assert.equal(client.supports('delivery_cursor_v2'), true);
    assert.deepEqual(observed, [true]);
    client.close();
  } finally {
    if (previousWebSocket === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = previousWebSocket;
    if (previousLocation === undefined) delete globalThis.location;
    else globalThis.location = previousLocation;
  }
});
