import test from 'node:test';
import assert from 'node:assert/strict';
import { loadProductionApi } from './test-support/load_solid_api.js';

async function transport(run) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const fetch = globalThis.fetch;
  const calls = [];
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: { getItem: (key) => key === 'aero_token' ? 'access' : null } } });
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), ...init });
    return new Response(String(url).includes('/export?') ? 'timestamp,actor,action,target,details\n' : '[]', {
      headers: { 'content-type': String(url).includes('/export?') ? 'text/csv' : 'application/json' },
    });
  };
  try { await run(await loadProductionApi(), calls); }
  finally { globalThis.fetch = fetch; if (descriptor) Object.defineProperty(globalThis, 'window', descriptor); else delete globalThis.window; }
}

test('audit JSON and CSV share all applied filters and exclusive cursor through the authenticated transport', async () => {
  await transport(async ({ api }, calls) => {
    const filters = { action: 'member.role_change', actor: 'actor /#1', target: '=1 & 2', after: '2026-01-01T00:00:00Z', until: '2026-01-02T00:00:00Z' };
    const controller = new AbortController();
    assert.deepEqual(await api.listAudit('team /#1', filters, 'event /#1', controller.signal), []);
    const csv = await api.exportAudit('team /#1', filters, 'event /#1', controller.signal);
    assert.ok(csv instanceof Blob);
    const expected = '?limit=50&action=member.role_change&actor=actor+%2F%231&target=%3D1+%26+2&after=2026-01-01T00%3A00%3A00Z&until=2026-01-02T00%3A00%3A00Z&before=event+%2F%231';
    assert.equal(calls[0].url, '/api/workspaces/team%20%2F%231/audit' + expected);
    assert.equal(calls[1].url, '/api/workspaces/team%20%2F%231/audit/export' + expected);
    assert.equal(calls[1].headers.Accept, 'text/csv');
    assert.ok(calls.every((call) => call.signal === controller.signal && call.headers.Authorization === 'Bearer access' && !call.url.includes('access')));
  });
});

test('audit JSON applies its byte budget before parsing and cancels an oversized announced response', async () => {
  await transport(async ({ api, ApiError }) => {
    let cancelled = false;
    globalThis.fetch = async () => new Response(new ReadableStream({ cancel() { cancelled = true; } }), {
      headers: { 'content-type': 'application/json', 'content-length': String(2 * 1024 * 1024 + 1) },
    });
    await assert.rejects(api.listAudit('team', {}), (error) => error instanceof ApiError && error.status === 413);
    assert.equal(cancelled, true);
  });
});

test('audit CSV enforces streamed bytes even without a content-length header', async () => {
  await transport(async ({ api, ApiError }) => {
    let cancelled = false;
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(2 * 1024 * 1024)); controller.enqueue(new Uint8Array(1)); },
      cancel() { cancelled = true; },
    }), { headers: { 'content-type': 'text/csv' } });
    await assert.rejects(api.exportAudit('team', {}), (error) => error instanceof ApiError && error.status === 413);
    assert.equal(cancelled, true);
  });
});
