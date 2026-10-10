import test from 'node:test';
import assert from 'node:assert/strict';
import { loadProductionApi } from './test-support/load_solid_api.js';
async function fixture(run) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window'); const fetch = globalThis.fetch; const calls = [];
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: { getItem: (key) => key === 'aero_token' ? 'access' : null } } });
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), ...init }); return init.method === 'DELETE' || String(url).includes('/requeue?') ? new Response(null, { status: 204 }) : new Response('{}', { headers: { 'content-type': 'application/json' } }); };
  try { await run(await loadProductionApi(), calls); }
  finally { globalThis.fetch = fetch; if (descriptor) Object.defineProperty(globalThis, 'window', descriptor); else delete globalThis.window; }
}
test('webhook transport binds room cursors, hides bearer credentials and preserves fixed creation inputs', async () => {
  await fixture(async ({ api }, calls) => {
    await api.listRoomWebhooks('room /#1', 'in /#1', 'out /#1');
    const body = { label: 'deploy', bot_name: 'Bot', client_create_id: 'stable-uuid' };
    await api.createIncomingHook('room /#1', body);
    await api.createOutgoingHook('room /#1', { url: 'https://receiver.example/hook', events: ['message'], client_create_id: 'stable-uuid' });
    assert.equal(calls[0].url, '/api/rooms/room%20%2F%231/webhooks?limit=50&incoming_before=in+%2F%231&outgoing_before=out+%2F%231');
    assert.deepEqual(JSON.parse(calls[1].body), body);
    assert.ok(calls.every((value) => value.headers.Authorization === 'Bearer access' && !value.url.includes('access')));
  });
});
test('delivery/DLQ pages use real server cursors and requeue holds its operation UUID', async () => {
  await fixture(async ({ api }, calls) => {
    await api.listHookDeliveries('hook /#1', true, 'delivery /#1');
    await api.requeueHookDelivery('delivery /#1', 'key /#1');
    await api.revokeHook('incoming', 'hook /#1');
    assert.equal(calls[0].url, '/api/webhooks/hook%20%2F%231/deliveries/dead?limit=50&before=delivery+%2F%231');
    assert.equal(calls[1].url, '/api/webhook-deliveries/delivery%20%2F%231/requeue?client_requeue_id=key%20%2F%231');
    assert.equal(calls[2].url, '/api/webhooks/incoming/hook%20%2F%231');
    assert.equal(calls[2].method, 'DELETE');
  });
});
test('webhook JSON is stream-bounded before parsing or exposing credential-bearing bodies', async () => {
  await fixture(async ({ api, ApiError }) => {
    let cancelled = false;
    globalThis.fetch = async () => new Response(new ReadableStream({ cancel() { cancelled = true; } }), { headers: { 'content-type': 'application/json', 'content-length': String(1024 * 1024 + 1) } });
    await assert.rejects(api.listRoomWebhooks('room'), (error) => error instanceof ApiError && error.status === 413);
    assert.equal(cancelled, true);
  });
});
