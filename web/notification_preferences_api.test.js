import test from 'node:test';
import assert from 'node:assert/strict';
import { loadProductionApi } from './test-support/load_solid_api.js';
async function fixture(run) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window'); const fetch = globalThis.fetch; const calls = [];
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: { getItem: (key) => key === 'aero_token' ? 'access' : null } } });
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), ...init }); return new Response('{}', { headers: { 'content-type': 'application/json' } }); };
  try { await run(await loadProductionApi(), calls); }
  finally { globalThis.fetch = fetch; if (descriptor) Object.defineProperty(globalThis, 'window', descriptor); else delete globalThis.window; }
}
test('daily DND and fixed absolute snooze use one caller-private authenticated transport', async () => {
  await fixture(async ({ api }, calls) => {
    await api.accountNotificationPreferences(); await api.setDailyDnd({ start_minute: 0, end_minute: 1440 });
    await api.setDailyDnd(null); await api.setNotificationSnooze('2099-01-01T00:00:00.000Z'); await api.setNotificationSnooze(null);
    assert.equal(calls[0].url, '/api/notifications/prefs/dnd');
    assert.deepEqual(JSON.parse(calls[1].body), { start_minute: 0, end_minute: 1440 });
    assert.deepEqual(JSON.parse(calls[2].body), { start_minute: null, end_minute: null });
    assert.deepEqual(JSON.parse(calls[3].body), { until: '2099-01-01T00:00:00.000Z' });
    assert.equal(calls[4].method, 'DELETE'); assert.ok(calls.every((call) => call.headers.Authorization === 'Bearer access'));
  });
});
test('room and thread mute use natural scoped targets and never query other participants muter lists', async () => {
  await fixture(async ({ api }, calls) => {
    await api.roomNotificationPreferences('room /#1'); await api.setRoomNotificationLevel('room /#1', 'none');
    await api.setRoomNotificationMute('room /#1', true); await api.setRoomNotificationMute('room /#1', false);
    await api.threadMuted('root /#1'); await api.setThreadMuted('root /#1', true); await api.setThreadMuted('root /#1', false);
    assert.equal(calls[0].url, '/api/rooms/room%20%2F%231/notification-level'); assert.deepEqual(JSON.parse(calls[1].body), { level: 'none' });
    assert.deepEqual(calls.slice(2).map((call) => [call.method, call.url]), [
      ['POST', '/api/rooms/room%20%2F%231/mute'], ['DELETE', '/api/rooms/room%20%2F%231/mute'],
      ['GET', '/api/threads/root%20%2F%231/mute'], ['POST', '/api/threads/root%20%2F%231/mute'], ['DELETE', '/api/threads/root%20%2F%231/mute'],
    ]);
  });
});
test('workspace status uses the existing private muted endpoint and mutations retain their natural target', async () => {
  await fixture(async ({ api }, calls) => {
    const abort = new AbortController();
    await api.workspaceNotificationPreferences('workspace /#1', abort.signal);
    await api.setWorkspaceNotificationMute('workspace /#1', true, abort.signal);
    await api.setWorkspaceNotificationMute('workspace /#1', false, abort.signal);
    assert.deepEqual(calls.map((call) => [call.method, call.url]), [
      ['GET', '/api/workspaces/workspace%20%2F%231/muted'], ['POST', '/api/workspaces/workspace%20%2F%231/mute'], ['DELETE', '/api/workspaces/workspace%20%2F%231/mute'],
    ]);
    assert.ok(calls.every((call) => call.headers.Authorization === 'Bearer access' && !call.body && call.signal === abort.signal));
  });
});
test('workspace private status rejects responses over the 8 KiB budget', async () => {
  await fixture(async ({ api, ApiError }) => {
    globalThis.fetch = async () => new Response('{}', { headers: { 'content-type': 'application/json', 'content-length': '8193' } });
    await assert.rejects(api.workspaceNotificationPreferences('team'), (error) => error instanceof ApiError && error.status === 413);
  });
});
test('preference reads have an 8 KiB streamed response limit before JSON parsing', async () => {
  await fixture(async ({ api, ApiError }) => {
    let cancelled = false;
    globalThis.fetch = async () => new Response(new ReadableStream({ cancel() { cancelled = true; } }), { headers: { 'content-type': 'application/json', 'content-length': '8193' } });
    await assert.rejects(api.accountNotificationPreferences(), (error) => error instanceof ApiError && error.status === 413); assert.equal(cancelled, true);
  });
});
