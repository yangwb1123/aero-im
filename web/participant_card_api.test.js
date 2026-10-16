import test from 'node:test';
import assert from 'node:assert/strict';
import { loadProductionApi } from './test-support/load_solid_api.js';

async function fixture(run) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const fetch = globalThis.fetch;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: { getItem: (key) => key === 'aero_token' ? 'access' : null } } });
  try { await run(await loadProductionApi()); }
  finally { globalThis.fetch = fetch; if (descriptor) Object.defineProperty(globalThis, 'window', descriptor); else delete globalThis.window; }
}
test('minimal participant card uses authenticated encoded target and shared abort transport, not full identity/profile inventories', async () => {
  await fixture(async ({ api }) => {
    let call;
    globalThis.fetch = async (url, init) => { call = { url, ...init }; return new Response('{}', { headers: { 'content-type': 'application/json' } }); };
    const abort = new AbortController(); await api.participantCard('participant /#1', abort.signal);
    assert.equal(call.url, '/api/participants/participant%20%2F%231/card');
    assert.equal(call.method, 'GET'); assert.equal(call.headers.Authorization, 'Bearer access');
    assert.equal(call.signal, abort.signal); assert.equal(call.body, undefined);
    assert.ok(!String(call.url).includes('access'));
  });
});
test('identity card streams are cancelled before an oversized success payload is parsed', async () => {
  await fixture(async ({ api, ApiError }) => {
    let cancelled = false;
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(8193)); }, cancel() { cancelled = true; },
    }), { headers: { 'content-type': 'application/json' } });
    await assert.rejects(api.participantCard('participant'), (error) => error instanceof ApiError && error.status === 413);
    assert.equal(cancelled, true);
  });
});
