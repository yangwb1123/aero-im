import test from 'node:test';
import assert from 'node:assert/strict';
import { loadProductionApi } from './test-support/load_solid_api.js';

async function withTransport(run) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousFetch = globalThis.fetch;
  const calls = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage: { getItem: (key) => key === 'aero_token' ? 'access' : null } },
  });
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), ...init });
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => [] };
  };
  try { await run((await loadProductionApi()).api, calls); }
  finally {
    globalThis.fetch = previousFetch;
    if (previousWindow === undefined) delete globalThis.window;
    else Object.defineProperty(globalThis, 'window', previousWindow);
  }
}

test('workspace adapters encode scope, trim inputs, and do not put invitation credentials in URLs', async () => {
  await withTransport(async (api, calls) => {
    await api.listWorkspaces();
    await api.createWorkspace(' Team ', 'team');
    await api.listWorkspaceMembers('workspace /#1');
    await api.directory('workspace /#1', ' Alice & Bob ', 50);
    await api.createInvitation('workspace /#1');
    await api.acceptInvitation(' secret-token ');
    await api.openDm('person /#1');
    await api.addRoomMember('room /#1', 'person-1');
    assert.deepEqual(calls.map(({ method, url }) => [method, url]), [
      ['GET', '/api/workspaces'],
      ['POST', '/api/workspaces'],
      ['GET', '/api/workspaces/workspace%20%2F%231/members?limit=50'],
      ['GET', '/api/workspaces/workspace%20%2F%231/directory?q=Alice+%26+Bob&limit=50&offset=50'],
      ['POST', '/api/workspaces/workspace%20%2F%231/invitations'],
      ['POST', '/api/invitations/accept'],
      ['POST', '/api/dm/person%20%2F%231'],
      ['POST', '/api/rooms/room%20%2F%231/members'],
    ]);
    assert.deepEqual(JSON.parse(calls[1].body), { name: 'Team', slug: 'team' });
    assert.deepEqual(JSON.parse(calls[4].body), { role: 'member', max_uses: 1, expires_in_secs: 259200 });
    assert.deepEqual(JSON.parse(calls[5].body), { token: 'secret-token' });
    assert.deepEqual(JSON.parse(calls[7].body), { participant_id: 'person-1' });
    assert.ok(calls.every((call) => call.headers.Authorization === 'Bearer access'));
    assert.ok(calls.every((call) => !call.url.includes('secret-token')));
  });
});

test('invitation creation only maps the bounded use and expiry choices', async () => {
  await withTransport(async (api, calls) => {
    await api.createInvitation('workspace /#1', { maxUses: 2, expiresInHours: 24 });
    assert.deepEqual(JSON.parse(calls[0].body), { role: 'member', max_uses: 2, expires_in_secs: 86400 });
    for (const invalid of [
      { maxUses: 0, expiresInHours: 24 },
      { maxUses: 3, expiresInHours: 24 },
      { maxUses: 2, expiresInHours: 1 },
      { maxUses: 2, expiresInHours: 168 },
      { maxUses: 2, expiresInHours: 24, role: 'owner' },
      { maxUses: '2', expiresInHours: 24 },
      null,
    ]) {
      assert.throws(() => api.createInvitation('workspace /#1', invalid));
    }
    assert.equal(calls.length, 1);
  });
});

test('room creation/listing preserve workspace scope and history uses a backward keyset', async () => {
  await withTransport(async (api, calls) => {
    await api.listRooms('workspace /#1');
    await api.createRoom('channel', ' Launch ', 'workspace /#1');
    await api.listMessages('room /#1', 'message /#1');
    assert.equal(calls[0].url, '/api/rooms?workspace_id=workspace+%2F%231');
    assert.deepEqual(JSON.parse(calls[1].body), { kind: 'channel', name: 'Launch', workspace_id: 'workspace /#1' });
    assert.equal(calls[2].url, '/api/rooms/room%20%2F%231/messages?limit=100&before=message+%2F%231');
  });
});
