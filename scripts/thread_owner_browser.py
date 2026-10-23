#!/usr/bin/env python3
"""T08 fresh-Chrome evidence: thread private snapshots across a new cache owner.

Run only against this task's disposable, fully migrated backend. The scenario
uses the real gateway, the real browser fetch/WebSocket stack, and an untouched
real `/api/messages/:id/thread` 200 held before an explicit new cache instance is
initialized for the same room and thread IDs. The held response is released
after the new owner starts; the old reply must never install.

The fetch wrapper awaits the REAL fetch (server 200, unchanged Response object)
and only delays handing the original response back to the app. It clones the
body solely to prove which response was held.
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import json
import os
import secrets
import subprocess
import sys
import time
import urllib.request
import uuid
from pathlib import Path

WORK = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(WORK / 'scripts'))
from im_ui_backend import isolated_backend, run as backend_run  # noqa: E402
from sfu_browser_smoke import create_page, wait_for_devtools_port, terminate_chrome  # noqa: E402

import websockets  # noqa: E402

ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
ROOT_BODY = 'T08 thread root body'
OLD_REPLY_BODY = 'T08 old owner reply body'
FRESH_REPLY_BODY = 'T08 fresh owner reply body'
ROOM_B_BODY = 'T08 room B cached body'


def ulid_to_uuid(value: str) -> uuid.UUID:
    if len(value) != 26 or any(char not in ALPHABET for char in value):
        raise RuntimeError(f'not a server ULID: {value!r}')
    integer = 0
    for char in value:
        integer = integer * 32 + ALPHABET.index(char)
    return uuid.UUID(int=integer)


def http(method: str, base: str, path: str, body: dict | None = None, token: str | None = None):
    headers = {'accept': 'application/json'}
    if token:
        headers['authorization'] = f'Bearer {token}'
    data = None
    if body is not None:
        headers['content-type'] = 'application/json'
        data = json.dumps(body).encode()
    request = urllib.request.Request(base + path, method=method, data=data, headers=headers)
    with urllib.request.urlopen(request, timeout=15) as response:
        payload = response.read()
        return json.loads(payload) if payload else None


async def ws_send(socket, room: str, text: str, reply_to: str | None = None) -> str:
    client_id = str(uuid.uuid4())
    await socket.send(json.dumps({'type': 'send_message', 'room_id': room,
                                  'blocks': [{'type': 'text', 'content': text}],
                                  'reply_to': reply_to, 'client_message_id': client_id}))
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        frame = json.loads(await asyncio.wait_for(socket.recv(), timeout=10))
        message = frame.get('message') or {}
        if frame.get('type') == 'message' and message.get('id') and text in json.dumps(message.get('blocks', [])):
            return message['id']
    raise RuntimeError('no message echo via WS')


def inject_script(root_id: str) -> str:
    return '''
(() => {
  const ROOT = %s;
  const ROOT_PATH = '/api/messages/' + ROOT;
  const THREAD_PATH = ROOT_PATH + '/thread';
  const state = {
    armed: false, phase: 'initial', requests: [], held: [], wsFrames: [], marks: [],
    oldReplySeen: false, freshReplySeen: false, rootSeen: false,
  };
  state.mark = (label, extra) => state.marks.push(Object.assign(
    { label, t: performance.now(), phase: state.phase, held: state.held.length }, extra || {}));
  const originalFetch = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const url = new URL(String(args[0]), location.href);
    const kind = url.pathname === THREAD_PATH ? 'thread' : url.pathname === ROOT_PATH ? 'root' : null;
    if (kind) state.requests.push({ kind, phase: state.phase, armed: state.armed,
      path: url.pathname + (url.search || ''), t: performance.now() });
    const response = await originalFetch(...args);
    if (!kind || !state.armed || !(state.phase === 'old' || state.phase === 'new')) return response;
    const body = await response.clone().text();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    state.held.push({ kind, phase: state.phase, path: url.pathname, status: response.status,
      body: body.slice(0, 600), release, gate, released: false, t: performance.now() });
    state.mark('held', { kind, phase: state.phase, status: response.status });
    await gate;
    return response;
  };
  state.release = (predicate) => state.held.forEach((entry) => {
    if (!entry.released && predicate(entry)) {
      entry.released = true; entry.release(); state.mark('released', { kind: entry.kind, phase: entry.phase });
    }
  });
  state.releasePhase = (phase) => state.release((entry) => entry.phase === phase);
  state.releaseKind = (phase, kind) => state.release((entry) => entry.phase === phase && entry.kind === kind);
  window.__t08 = state;
  const check = () => {
    const dialog = document.querySelector('.thread-dialog') || document.querySelector('[role=dialog]');
    const text = dialog ? dialog.textContent : '';
    if (!state.oldReplySeen && text.includes(%s)) { state.oldReplySeen = true; state.mark('oldReplyVisible'); }
    if (!state.freshReplySeen && text.includes(%s)) { state.freshReplySeen = true; state.mark('freshReplyVisible'); }
    if (!state.rootSeen && text.includes(%s)) { state.rootSeen = true; state.mark('rootVisible'); }
  };
  const startObserver = () => new MutationObserver(check).observe(document.documentElement,
    { childList: true, subtree: true, characterData: true });
  if (document.documentElement) startObserver();
  else document.addEventListener('DOMContentLoaded', startObserver, { once: true });
  const RealWebSocket = window.WebSocket;
  const Wrapped = function (...args) {
    const socket = new RealWebSocket(...args);
    socket.addEventListener('message', (event) => {
      try {
        const frame = JSON.parse(event.data);
        if (['welcome', 'delivery_scope', 'delivery_cache_scope', 'delivery_ready'].includes(frame.type)) {
          state.wsFrames.push({ type: frame.type, session_id: frame.session_id, cache_id: frame.cache_id,
            rooms: Array.isArray(frame.rooms) ? frame.rooms.length : undefined });
        }
      } catch {}
    });
    return socket;
  };
  for (const key of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) Wrapped[key] = RealWebSocket[key];
  Wrapped.prototype = RealWebSocket.prototype;
  window.WebSocket = Wrapped;
  check();
})();
''' % (json.dumps(root_id), json.dumps(OLD_REPLY_BODY), json.dumps(FRESH_REPLY_BODY), json.dumps(ROOT_BODY))


async def evaluate_until(page, expression: str, label: str, timeout: float = 25.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = await page.evaluate(expression)
        if value:
            return value
        await asyncio.sleep(0.1)
    raise RuntimeError(f'timed out: {label}')


async def run(args) -> dict:
    run_dir = Path(args.run_dir)
    run_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(run_dir, 0o700)
    evidence: dict = {'utc': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
                      'run_dir': str(run_dir), 'scenario': 'thread-owner-fresh-cache'}
    with isolated_backend(run_dir, start_gateway=True,
                          pg_image='pgvector/pgvector:pg16', redis_image='redis:7-alpine') as base:
        evidence['base'] = base
        pg = (run_dir / 'pg-container.txt').read_text().strip()
        versions = {}
        for label, command in {
            'postgres': ['psql', '-U', 'aero', '-d', 'aero_ui', '-Atc', 'select version()'],
            'redis': ['redis-server', '--version'],
            'nats': ['nats-server', '--version'],
        }.items():
            versions[label] = backend_run(
                'docker', 'exec', pg if label == 'postgres' else pg.replace('-pg', '-' + label), *command,
            ).stdout.strip()
        evidence['versions'] = versions

        nonce = secrets.token_hex(4)
        session = http('POST', base, '/api/auth/register', {
            'email': f't08-{nonce}@example.test', 'display_name': 'T08',
            'password': f'T08-{nonce}-pass!',
        })
        token = session['access_token']
        pid = session['participant']['id']
        room_a = http('POST', base, '/api/rooms', {'kind': 'group', 'name': 'T08 room A'}, token)['id']
        room_b = http('POST', base, '/api/rooms', {'kind': 'group', 'name': 'T08 room B'}, token)['id']
        evidence.update(room_a=room_a, room_b=room_b, participant=pid)
        socket = await websockets.connect(f"{base.replace('http', 'ws')}/ws?token={token}", open_timeout=10)
        welcome = json.loads(await socket.recv())
        assert welcome.get('type') == 'welcome', welcome
        await socket.send(json.dumps({'type': 'join_room', 'room_id': room_a}))
        while True:
            frame = json.loads(await asyncio.wait_for(socket.recv(), timeout=10))
            if frame.get('type') == 'presence':
                break
        root_id = await ws_send(socket, room_a, ROOT_BODY)
        old_reply_id = await ws_send(socket, room_a, OLD_REPLY_BODY, reply_to=root_id)
        for index in range(4):
            await ws_send(socket, room_a, f'T08 filler {index:03d}')
        await ws_send(socket, room_b, ROOM_B_BODY)
        evidence.update(root_id=root_id, old_reply_id=old_reply_id)

        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            rows = http('GET', base, f'/api/rooms/{room_a}/messages?limit=100', token=token)
            if any(row.get('id') == root_id for row in rows):
                break
            await asyncio.sleep(0.2)
        else:
            raise RuntimeError('seeded root did not become visible through the real REST list')

        chrome = args.chrome
        profile = run_dir / 'chrome-profile'
        profile.mkdir(mode=0o700)
        os.chmod(profile, 0o700)
        with (run_dir / 'chrome.log').open('wb') as log:
            process = subprocess.Popen([
                chrome, '--headless=new', '--no-sandbox', '--disable-gpu',
                '--disable-dev-shm-usage', '--disable-background-timer-throttling', '--no-first-run',
                '--no-default-browser-check', '--no-proxy-server', '--remote-debugging-port=0',
                '--remote-allow-origins=*', f'--user-data-dir={profile}', 'about:blank',
            ], stdout=subprocess.DEVNULL, stderr=log, start_new_session=True)
        page = None
        try:
            port = await wait_for_devtools_port(profile, process, 20)
            page = await create_page(port, base, 30)
            await evaluate_until(page, 'document.querySelector(".auth-form") ? true : false', 'auth surface', 20)
            await page.command('Page.addScriptToEvaluateOnNewDocument', {'source': inject_script(root_id)})
            await page.evaluate('''(() => {
              localStorage.setItem('aero_token', %s);
              localStorage.setItem('aero_refresh', %s);
              localStorage.setItem('aero_pid', %s);
            })()''' % (json.dumps(token), json.dumps(session['refresh_token']), json.dumps(pid)))
            await page.command('Page.reload', {})
            await evaluate_until(page, 'document.querySelector(".chat-page") ? true : false',
                                 'authenticated chat shell', 30)
            await evaluate_until(page, '[...document.querySelectorAll(".room-item")].length >= 2',
                                 'two room entries', 20)

            async def room_click(name: str):
                await page.evaluate('''(() => {
                  const item = [...document.querySelectorAll('.room-item')].find((el) => el.textContent.includes(%s));
                  if (!item) throw new Error('missing room item');
                  item.click();
                })()''' % json.dumps(name))

            await room_click('T08 room B')
            await evaluate_until(page, 'document.body.textContent.includes(%s)' % json.dumps(ROOM_B_BODY),
                                 'room B cached body', 20)
            await room_click('T08 room A')
            await evaluate_until(page, 'document.body.textContent.includes(%s)' % json.dumps(ROOT_BODY),
                                 'room A root', 20)

            await page.evaluate('''(() => {
              const button = document.querySelector(%s);
              if (!button) throw new Error('missing thread control');
              button.click();
            })()''' % json.dumps(f'[aria-label="查看线程 {root_id}"]'))
            await evaluate_until(page, 'window.__t08.oldReplySeen && window.__t08.rootSeen',
                                 'established thread root/reply snapshots', 20)
            evidence['initial_thread_visible'] = await page.evaluate(
                '({oldReply: window.__t08.oldReplySeen, root: window.__t08.rootSeen})')

            # Hold the next real thread refresh (root + /thread) before release.
            await page.evaluate('window.__t08.armed = true; window.__t08.phase = "old"; window.__t08.mark("armed-old")')
            await page.evaluate('''(() => {
              const button = [...document.querySelectorAll('.thread-dialog button')]
                .find((el) => el.textContent.includes('刷新线程'));
              if (!button) throw new Error('missing thread refresh');
              button.click();
            })()''')
            await evaluate_until(page, 'window.__t08.held.filter((e) => e.phase === "old" && e.kind === "thread").length >= 1',
                                 'held old owner thread GET200', 20)
            old_thread = await page.evaluate(
                'window.__t08.held.find((e) => e.phase === "old" && e.kind === "thread")')
            evidence['old_thread_held'] = {
                'status': old_thread['status'], 'hasOldReply': OLD_REPLY_BODY in old_thread['body'],
                'hasFreshReply': FRESH_REPLY_BODY in old_thread['body'],
            }
            if old_thread['status'] != 200 or OLD_REPLY_BODY not in old_thread['body']:
                raise RuntimeError(f'held old thread response unexpected: {old_thread}')

            # Add a reply that can only be installed by a read issued AFTER the
            # owner switch. The open panel has no snapshot for it yet.
            await ws_send(socket, room_a, FRESH_REPLY_BODY, reply_to=root_id)

            # Destructive cache-owner transition: drop the cached other room,
            # refresh the accessible rooms, then explicitly initialize a new
            # cache instance for the SAME room/thread IDs.
            backend_run('docker', 'exec', pg, 'psql', '-U', 'aero', '-d', 'aero_ui',
                        '-v', 'ON_ERROR_STOP=1', '-Atc',
                        f"DELETE FROM room_members WHERE room_id='{ulid_to_uuid(room_b)}' "
                        f"AND participant_id='{ulid_to_uuid(pid)}'")
            await page.evaluate('''(() => {
              const button = [...document.querySelectorAll('button')]
                .find((el) => el.textContent.trim() === '刷新房间');
              if (!button) throw new Error('missing room refresh');
              button.click();
            })()''')
            await evaluate_until(page, 'document.querySelector(".delivery-cache-banner")?.dataset.cacheState === "lost"',
                                 'cache lost', 20)
            await page.evaluate('window.__t08.mark("cacheLost")')
            evidence['after_lost'] = await page.evaluate('''(() => {
              const dialog = document.querySelector('.thread-dialog');
              const text = dialog ? dialog.textContent : '';
              return { threadOpen: Boolean(dialog), oldReply: text.includes(%s), root: text.includes(%s) };
            })()''' % (json.dumps(OLD_REPLY_BODY), json.dumps(ROOT_BODY)))
            if evidence['after_lost']['oldReply'] or evidence['after_lost']['root']:
                raise RuntimeError('old private thread snapshots survived cache-owner loss')

            await page.evaluate('window.__t08.phase = "new"; window.__t08.mark("initialize-new-owner")')
            await page.evaluate('''(() => {
              const button = [...document.querySelectorAll('.delivery-cache-banner button')]
                .find((el) => el.textContent.includes('初始化'));
              if (!button) throw new Error('missing initialize control');
              button.click();
            })()''')
            await evaluate_until(page, 'document.querySelector(".delivery-cache-banner")?.dataset.cacheState === "ready"',
                                 'new cache ready', 30)
            # The new owner first re-resolves the selected root. Release that
            # root response so the batched /thread request is actually issued,
            # then park only the new /thread response.
            await evaluate_until(page, '''window.__t08.held.some((e) => e.phase === "new" && e.kind === "root")''',
                                 'new owner root resolution parked', 20)
            await page.evaluate('window.__t08.releaseKind("new", "root")')
            await evaluate_until(page, '''window.__t08.held.some((e) => e.phase === "new" && e.kind === "thread")''',
                                 'new owner thread read parked', 20)
            evidence['new_owner_held'] = await page.evaluate(
                'window.__t08.held.filter((e) => e.phase === "new").map((e) => ({kind: e.kind, status: e.status}))')
            evidence['same_thread_open'] = await page.evaluate(
                'Boolean(document.querySelector(".thread-dialog"))')
            evidence['before_old_release'] = await page.evaluate('''(() => {
              const text = document.querySelector('.thread-dialog')?.textContent ?? '';
              return { oldReply: text.includes(%s), freshReply: text.includes(%s) };
            })()''' % (json.dumps(OLD_REPLY_BODY), json.dumps(FRESH_REPLY_BODY)))

            # Release ONLY the old owner's /thread 200. Its ticket must be stale.
            await page.evaluate('window.__t08.mark("release-old-owner")')
            await page.evaluate('window.__t08.releaseKind("old", "thread")')
            await asyncio.sleep(1.0)
            evidence['after_old_release'] = await page.evaluate('''(() => {
              const text = document.querySelector('.thread-dialog')?.textContent ?? '';
              return { oldReply: text.includes(%s), freshReply: text.includes(%s),
                requests: window.__t08.requests, marks: window.__t08.marks };
            })()''' % (json.dumps(OLD_REPLY_BODY), json.dumps(FRESH_REPLY_BODY)))
            if evidence['after_old_release']['oldReply']:
                raise RuntimeError('old owner /thread 200 installed after the cache-owner switch')

            await page.evaluate('window.__t08.releasePhase("new"); window.__t08.armed = false')
            await evaluate_until(page, 'window.__t08.freshReplySeen', 'new owner thread read installed', 25)
            await asyncio.sleep(0.5)
            evidence['final'] = await page.evaluate('''(() => {
              const text = document.querySelector('.thread-dialog')?.textContent ?? '';
              return { oldReply: text.includes(%s), freshReply: text.includes(%s),
                bannerState: document.querySelector('.delivery-cache-banner')?.dataset.cacheState ?? '',
                requests: window.__t08.requests, held: window.__t08.held.map((e) => ({kind: e.kind, phase: e.phase, status: e.status, released: e.released})),
                marks: window.__t08.marks, wsFrames: window.__t08.wsFrames };
            })()''' % (json.dumps(OLD_REPLY_BODY), json.dumps(FRESH_REPLY_BODY)))
            # The fresh owner page legitimately contains both server replies;
            # the proof is that the OLD response alone never installed one
            # (checked before releasing the new owner's /thread 200).
            if not evidence['final']['freshReply']:
                raise RuntimeError(f'final thread installation unexpected: {evidence["final"]}')
            screenshot = await page.command('Page.captureScreenshot', {'format': 'png'})
            (run_dir / 'final.png').write_bytes(base64.b64decode(screenshot['data']))
            return evidence
        finally:
            if page is not None:
                await page.close()
            terminate_chrome(process)
            try:
                await socket.close()
            except Exception:
                pass


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--run-dir', required=True)
    parser.add_argument('--chrome', default='/usr/bin/google-chrome')
    parser.add_argument('--out', required=True)
    args = parser.parse_args()
    evidence = asyncio.run(run(args))
    Path(args.out).write_text(json.dumps(evidence, indent=2, sort_keys=True) + '\n')
    print(json.dumps({
        'final': evidence['final'],
        'after_old_release': evidence['after_old_release'],
        'after_lost': evidence['after_lost'],
        'old_thread_held': evidence['old_thread_held'],
    }, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
