import test from 'node:test';
import assert from 'node:assert/strict';
import { loadProductionApi } from './test-support/load_solid_api.js';

async function transport(run) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousFetch = globalThis.fetch;
  const storage = new Map([['aero_token', 'access'], ['aero_pid', 'person-a']]);
  const calls = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage: { getItem: (key) => storage.get(key) ?? null } },
  });
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), ...init });
    return new Response('{}', { headers: { 'content-type': 'application/json' } });
  };
  try { await run(await loadProductionApi(), calls, storage); }
  finally {
    globalThis.fetch = previousFetch;
    if (previousWindow === undefined) delete globalThis.window;
    else Object.defineProperty(globalThis, 'window', previousWindow);
  }
}

test('scoped multipart upload preserves bytes, field name, abort signal, and browser boundary', async () => {
  await transport(async ({ api }, calls) => {
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    const controller = new AbortController();
    await api.uploadBlob('room /#1', file, controller.signal);
    assert.equal(calls[0].url, '/api/rooms/room%20%2F%231/blobs');
    assert.equal(calls[0].headers.Authorization, 'Bearer access');
    assert.equal(calls[0].headers['Content-Type'], undefined);
    assert.equal(calls[0].body.get('file').name, 'notes.txt');
    assert.equal(await calls[0].body.get('file').text(), 'hello');
    assert.equal(calls[0].signal, controller.signal);
  });
});

test('protected byte downloads do not parse binary as JSON or put auth tokens in URLs', async () => {
  await transport(async ({ api }, calls) => {
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), ...init });
      return new Response(new Uint8Array([0, 1, 2, 255]), { headers: { 'content-type': 'image/png', 'content-length': '4' } });
    };
    const blob = await api.downloadBlob('blob /#1');
    assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [0, 1, 2, 255]);
    assert.equal(blob.type, 'image/png');
    assert.equal(calls[0].url, '/api/blobs/blob%20%2F%231');
    assert.equal(calls[0].headers.Authorization, 'Bearer access');
  });
});

test('binary limits reject oversized metadata and oversized streamed bodies without retaining them', async () => {
  await transport(async ({ api }) => {
    globalThis.fetch = async () => new Response('small', { headers: { 'content-length': String(32 * 1024 * 1024 + 1) } });
    await assert.rejects(api.downloadBlob('oversized'), (error) => error.status === 413);
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(16 * 1024 * 1024));
        controller.enqueue(new Uint8Array(17 * 1024 * 1024));
        controller.close();
      },
    }));
    await assert.rejects(api.downloadBlob('oversized-stream'), (error) => error.status === 413);
  });
});

test('2FA and unread APIs preserve exact server fields and never include secrets in URLs', async () => {
  await transport(async ({ api }, calls) => {
    await api.twoFactorStatus();
    await api.enrollTwoFactor();
    await api.verifyTwoFactor(' 123456 ');
    await api.disableTwoFactor(' 123456 ');
    await api.recoveryCodes(' 123456 ');
    await api.unreadSummary();
    await api.markRead('room /#1', 'message-1');
    assert.deepEqual(calls.map(({ method, url }) => [method, url]), [
      ['GET', '/api/me/2fa'], ['POST', '/api/me/2fa/enroll'], ['POST', '/api/me/2fa/verify'],
      ['DELETE', '/api/me/2fa'], ['POST', '/api/me/2fa/recovery-codes'],
      ['GET', '/api/me/unread-summary'], ['POST', '/api/rooms/room%20%2F%231/read'],
    ]);
    for (const index of [2, 3, 4]) assert.deepEqual(JSON.parse(calls[index].body), { code: '123456' });
    assert.deepEqual(JSON.parse(calls[6].body), { last_message_id: 'message-1' });
    assert.ok(calls.every((call) => !call.url.includes('123456')));
  });
});

test('search and AI requests carry bounded payloads and stable provider-operation keys', async () => {
  await transport(async ({ api }, calls) => {
    const operation = 'f58fd109-762e-48a6-8cce-7ecfefec3ec2';
    await api.searchRoom('room /#1', ' query ', 'hybrid', operation);
    await api.askRoom('room /#1', ' question ', operation);
    await api.summarizeRoom('room /#1', operation);
    assert.equal(calls[0].url, '/api/rooms/room%20%2F%231/search');
    assert.deepEqual(JSON.parse(calls[0].body), { query: 'query', mode: 'hybrid', limit: 30 });
    assert.deepEqual(JSON.parse(calls[1].body), { room_id: 'room /#1', question: 'question', k: 8, agentic: false });
    assert.deepEqual(JSON.parse(calls[2].body), { room_id: 'room /#1', last_n: 50 });
    assert.ok(calls.every((call) => call.headers['Idempotency-Key'] === operation));
  });
});

test('collaboration adapters preserve confirmed input, create UUIDs, and actual ballot fields', async () => {
  await transport(async ({ api }, calls) => {
    const operation = 'f58fd109-762e-48a6-8cce-7ecfefec3ec2';
    const room = 'room /#1';
    await api.createTask(room, { title: 'reviewed', assignee_id: 'actor' }, operation);
    await api.extractActionItems(room, operation);
    await api.confirmTaskBatch(room, ['first', 'second'], operation);
    await api.createPoll(room, { question: 'choose', options: ['A', 'B'], multi: true, anonymous: true }, operation);
    await api.votePoll('poll /#1', [0, 1]);
    await api.closePoll('poll /#1');
    assert.deepEqual(JSON.parse(calls[0].body), { title: 'reviewed', assignee_id: 'actor', client_create_id: operation });
    assert.equal(calls[1].url, '/api/rooms/room%20%2F%231/action-items?persist=false');
    assert.equal(calls[1].headers['Idempotency-Key'], operation);
    assert.deepEqual(JSON.parse(calls[2].body), { titles: ['first', 'second'], client_create_id: operation });
    assert.equal(calls[2].url, '/api/rooms/room%20%2F%231/tasks/batch');
    assert.deepEqual(JSON.parse(calls[3].body), { question: 'choose', options: ['A', 'B'], multi: true, anonymous: true, client_create_id: operation });
    assert.deepEqual(JSON.parse(calls[4].body), { option_idxs: [0, 1] });
    assert.equal(calls[4].url, '/api/polls/poll%20%2F%231/vote');
    assert.equal(calls[5].url, '/api/polls/poll%20%2F%231/close');
  });
});

test('a bound account cannot mutate the newly stored account, including torn JWT/PID pairs', async () => {
  await transport(async ({ api, bindAccountScope }, calls, storage) => {
    const release = bindAccountScope('person-a');
    try {
      storage.set('aero_pid', 'person-b');
      await assert.rejects(api.enrollTwoFactor(), (error) => error.status === 409);
      assert.equal(calls.length, 0);
      storage.set('aero_pid', 'person-a');
      const payload = globalThis.Buffer.from(JSON.stringify({ sub: 'person-b' })).toString('base64url');
      storage.set('aero_token', `header.${payload}.signature`);
      await assert.rejects(api.enrollTwoFactor(), (error) => error.status === 409);
      assert.equal(calls.length, 0);
    } finally { release(); }
  });
});

test('a late successful response for the previous account is not returned to the caller', async () => {
  await transport(async ({ api }, _calls, storage) => {
    let resolve;
    globalThis.fetch = () => new Promise((finish) => { resolve = finish; });
    const pending = api.me();
    storage.set('aero_pid', 'person-b');
    storage.set('aero_token', 'other-access');
    resolve(new Response('{"id":"person-a"}', { headers: { 'content-type': 'application/json' } }));
    await assert.rejects(pending, (error) => error.status === 409);
  });
});

test('thread adapters use bounded exclusive paging and caller-private follow/level/read contracts', async () => {
  await transport(async ({ api }, calls) => {
    const root = 'root /#1';
    await api.threadPage(root, 'after /#1');
    await api.threadFollowing(root);
    await api.setThreadFollowing(root, true);
    await api.setThreadFollowing(root, false);
    await api.setThreadLevel(root, 'mentions');
    await api.readWholeThread(root);
    await api.messageContext(root);
    assert.equal(calls[0].url, '/api/messages/root%20%2F%231/thread?limit=50&after=after+%2F%231');
    assert.deepEqual(calls.slice(1).map(({ method, url }) => [method, url]), [
      ['GET', '/api/messages/root%20%2F%231/follow'], ['PUT', '/api/messages/root%20%2F%231/follow'],
      ['DELETE', '/api/messages/root%20%2F%231/follow'], ['PUT', '/api/messages/root%20%2F%231/thread-notification-level'],
      ['POST', '/api/messages/root%20%2F%231/read'], ['GET', '/api/messages/root%20%2F%231/context?window=1&consistency=strong'],
    ]);
    assert.deepEqual(JSON.parse(calls[4].body), { level: 'mentions' });
  });
});

test('inbox read preserves exact IDs without an all-read or message-delivery cursor', async () => {
  await transport(async ({ api }, calls) => {
    await api.listNotifications(true, 'before /#1'); await api.readNotifications(['notice-1']);
    assert.equal(calls[0].url, '/api/notifications?limit=50&unread=true&before=before+%2F%231');
    assert.deepEqual(JSON.parse(calls[1].body), { ids: ['notice-1'], all: false });
  });
});

test('profile updates distinguish full replacement, identity null clears and relative status expiry', async () => {
  await transport(async ({ api }, calls) => {
    const fields = { title: 'Engineer', pronouns: null, timezone: null, phone: null, status_text: null };
    await api.replaceMyProfile(fields); await api.updateMyIdentity('Alice', null); await api.updateMyStatus('Away', null, 60);
    assert.deepEqual(JSON.parse(calls[0].body), fields);
    assert.deepEqual(JSON.parse(calls[1].body), { display_name: 'Alice', avatar_url: null });
    assert.deepEqual(JSON.parse(calls[2].body), { status_text: 'Away', status_emoji: null, expires_in_mins: 60 });
  });
});

test('invitation management uses bounded keyset pages and natural-ID revocation', async () => {
  await transport(async ({ api }, calls) => {
    await api.listInvitations('workspace /#1', 'before /#1'); await api.revokeInvitation('invitation /#1');
    assert.equal(calls[0].url, '/api/workspaces/workspace%20%2F%231/invitations?limit=50&before=before+%2F%231');
    assert.equal(calls[1].url, '/api/invitations/invitation%20%2F%231'); assert.equal(calls[1].method, 'DELETE');
  });
});
