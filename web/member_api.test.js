import test from 'node:test';
import assert from 'node:assert/strict';
import { loadProductionApi } from './test-support/load_solid_api.js';

test('member governance encodes scope, separates own authority from page, and preserves role snapshots', async () => {
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const fetch = globalThis.fetch;
  const calls = [];
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: { getItem: (key) => key === 'aero_token' ? 'access' : null } } });
  globalThis.fetch = async (url, init) => {
    calls.push({ url, ...init });
    return new Response('{}', { headers: { 'content-type': 'application/json' } });
  };
  try {
    const { api } = await loadProductionApi();
    await api.workspaceMembership('team /#1');
    await api.listWorkspaceMembers('team /#1', 'person /#1');
    await api.changeWorkspaceMemberRole('team /#1', 'person /#1', 'admin', 'member');
    await api.removeWorkspaceMember('team /#1', 'person /#1', 'admin');
    assert.deepEqual(calls.map(({ method, url }) => [method, url]), [
      ['GET', '/api/workspaces/team%20%2F%231/membership'],
      ['GET', '/api/workspaces/team%20%2F%231/members?limit=50&after=person+%2F%231'],
      ['PATCH', '/api/workspaces/team%20%2F%231/members/person%20%2F%231'],
      ['DELETE', '/api/workspaces/team%20%2F%231/members/person%20%2F%231?expected_role=admin'],
    ]);
    assert.deepEqual(JSON.parse(calls[2].body), { role: 'admin', expected_role: 'member' });
    assert.ok(calls.every((call) => call.headers.Authorization === 'Bearer access'));
  } finally {
    globalThis.fetch = fetch;
    if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor);
    else delete globalThis.window;
  }
});
