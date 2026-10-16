#!/usr/bin/env python3
"""Real WS/PG regression for dynamic room barriers; always an owned disposable backend.

Build the current aero-server/aero-cli first. SQL is limited to this run's owned
PG: bounded history/cursor fixtures, observations and a temporary read lock.
No provider, bus frame, send, ACK, authorization or HTTP result is mocked.
"""
import argparse
import asyncio
import contextlib
import inspect
import json
from pathlib import Path
import secrets
import subprocess
import tempfile
import urllib.error
import urllib.request

import websockets

from im_ui_backend import isolated_backend
from im_browser_smoke import fixture_sql, ulid_uuid, observe_delivery_cursor


class Api:
    def __init__(self, base, session=None):
        self.base = base
        self.session = session

    def request(self, method, path, body=None):
        headers = {'Content-Type': 'application/json'}
        if self.session:
            headers['Authorization'] = 'Bearer ' + self.session['access_token']
        data = json.dumps(body).encode() if body is not None else None
        request = urllib.request.Request(self.base + path, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=10) as response:
                raw = response.read(2 * 1024 * 1024 + 1)
                if len(raw) > 2 * 1024 * 1024:
                    raise RuntimeError('test response exceeds byte budget')
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as error:
            detail = error.read(2048).decode('utf-8', 'replace') if error.code >= 500 else ''
            raise RuntimeError(f'owned API {method} {path} failed with HTTP {error.code}: {detail}') from None

    def register(self, nonce, label):
        self.session = self.request('POST', '/api/auth/register', {
            'email': f'ws-room-{label}-{nonce}@example.test', 'password': 'AeroRoomSmoke!12345',
            'display_name': f'WS room {label}',
        })
        return self

    @property
    def actor(self):
        return self.session['participant']['id']

    @contextlib.asynccontextmanager
    async def socket(self, *, cursors=True, session_scope=False):
        uri = self.base.replace('http://', 'ws://', 1) + '/ws' + ('?cursors=1' if cursors else '')
        if session_scope:
            uri += ('&' if cursors else '?') + 'cursor_scope=session'
        # Non-browser credential path: never put bearer material into URL/logs.
        keyword = 'additional_headers' if 'additional_headers' in inspect.signature(websockets.connect).parameters else 'extra_headers'
        async with websockets.connect(uri, **{keyword: {'Authorization': 'Bearer ' + self.session['access_token']}}, open_timeout=5, max_size=512 * 1024) as socket:
            yield socket


def compact(frame):
    return {'type': frame.get('type'), 'room': frame.get('room_id') or frame.get('message', {}).get('room_id'),
            'ordinal': frame.get('delivery_ordinal'), 'id': frame.get('message', {}).get('id')}


async def until(socket, predicate, timeout=8):
    frames = []
    async def consume():
        for _ in range(1024):
            frame = json.loads(await socket.recv())
            frames.append(compact(frame))
            if predicate(frame):
                return frame
        raise RuntimeError('bounded frame budget exhausted')
    try:
        frame = await asyncio.wait_for(consume(), timeout)
    except asyncio.TimeoutError:
        raise RuntimeError('owned WS did not reach the expected barrier/frame') from None
    return frame, frames


async def initial(socket):
    welcome, _ = await until(socket, lambda frame: frame.get('type') == 'welcome')
    if 'delivery_room_ready_v1' not in welcome.get('capabilities', []):
        raise RuntimeError('current gateway does not advertise scoped barrier capability')
    ready, _ = await until(socket, lambda frame: frame.get('type') == 'delivery_ready')
    return {room['room_id'] for room in ready['rooms']}


def seed(directory, room, owner, count):
    if not 1 <= count <= 205:
        raise RuntimeError('fixture message bound exceeded')
    fixture_sql(directory, f"""INSERT INTO messages (id, room_id, sender_id, blocks)
        SELECT gen_random_uuid(), '{ulid_uuid(room)}', '{ulid_uuid(owner)}',
        jsonb_build_array(jsonb_build_object('type','text','content','owned room history ' || n))
        FROM generate_series(1,{count}) AS n;""")


def seed_floor(directory, actor, room):
    fixture_sql(directory, f"""INSERT INTO delivery_cursors
        (participant_id,room_id,last_delivered_message_id,last_delivery_ordinal,last_seq)
        SELECT '{ulid_uuid(actor)}',room_id,id,delivery_ordinal,0 FROM messages
        WHERE room_id='{ulid_uuid(room)}' AND delivery_ordinal=1;""")


@contextlib.contextmanager
def held_messages(directory):
    name = (directory / 'pg-container.txt').read_text().strip()
    if not name.startswith('aero-im-ui-') or not name.endswith('-pg'):
        raise RuntimeError('lock container ownership invalid')
    # Only an owned psql session; no system/shared PG signal or migration edits.
    with (directory / 'lock-errors.log').open('w') as errors:
        process = subprocess.Popen(['docker', 'exec', '-i', name, 'psql', '-U', 'aero', '-d', 'aero_ui', '-qAt', '-v', 'ON_ERROR_STOP=1'],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=errors, text=True, bufsize=1)
        try:
            process.stdin.write("SET lock_timeout='5s'; BEGIN; LOCK TABLE messages IN ACCESS EXCLUSIVE MODE;\n\\echo owned-lock-acquired\n")
            process.stdin.flush()
            yield process
        finally:
            if process.poll() is None:
                try:
                    process.stdin.write('ROLLBACK;\n\\q\n'); process.stdin.flush(); process.stdin.close()
                    process.wait(timeout=5)
                except (BrokenPipeError, subprocess.TimeoutExpired):
                    process.kill(); process.wait(timeout=5)
            process.stdout.close()


async def acquired(process):
    line = await asyncio.wait_for(asyncio.to_thread(process.stdout.readline), 6)
    if line.strip() != 'owned-lock-acquired':
        raise RuntimeError('owned lock was not acquired')


async def blocked_replay(directory):
    for _ in range(80):
        value = fixture_sql(directory, """SELECT count(*) FROM pg_stat_activity WHERE wait_event_type='Lock'
            AND query ILIKE '%FROM messages%' AND query ILIKE '%ORDER BY delivery_ordinal%';""")
        if int(value) > 0:
            return
        await asyncio.sleep(.05)
    raise RuntimeError('dynamic replay did not wait at the controlled PG page read')


async def cursor_reached(directory, actor, room, ordinal):
    for _ in range(80):
        if observe_delivery_cursor(directory, actor, room) == ordinal:
            return
        await asyncio.sleep(.05)
    raise RuntimeError('applied scoped cursor ACK did not reach owned PG')


async def exercise(base, directory):
    nonce = secrets.token_hex(5)
    owner = Api(base).register(nonce, 'owner')
    member = Api(base).register(nonce, 'member')
    async with member.socket() as socket:
        snapshot = await initial(socket)
        workspace = owner.request('POST', '/api/workspaces', {'name': 'Owned room barrier', 'slug': 'ws-room-' + nonce})['id']
        invitation = owner.request('POST', f'/api/workspaces/{workspace}/invitations', {'role': 'member', 'max_uses': 1, 'expires_in_secs': 3600})
        member.request('POST', '/api/invitations/accept', {'token': invitation['token']})
        room = owner.request('POST', '/api/rooms', {'workspace_id': workspace, 'kind': 'group', 'name': 'Owned forward room'})['id']
        if room in snapshot:
            raise RuntimeError('new fixture room accidentally exists in the initial snapshot')
        seed(directory, room, owner.actor, 205)
        # Workspace membership alone cannot grant the scoped barrier or data.
        await socket.send(json.dumps({'type': 'join_room', 'room_id': room}))
        denied, frames = await until(socket, lambda frame: frame.get('type') == 'error')
        if denied.get('code') != 'forbidden' or any(frame['room'] == room and frame['type'] in ('message', 'delivery_room_ready') for frame in frames):
            raise RuntimeError('non-room member received replay/ACK authority')
        owner.request('POST', f'/api/rooms/{room}/members', {'participant_id': member.actor})
        seed_floor(directory, member.actor, room)
        async with owner.socket() as producer:
            await initial(producer)
            with held_messages(directory) as process:
                await acquired(process)
                await socket.send(json.dumps({'type': 'join_room', 'room_id': room}))
                await blocked_replay(directory)
                # Real authorized NATS Typing passes on the producer connection,
                # while the recipient's live queue waits behind the replay gate.
                await producer.send(json.dumps({'type': 'typing', 'room_id': room, 'on': True}))
                await until(producer, lambda frame: frame.get('type') == 'typing' and frame.get('room_id') == room)
            ready, frames = await until(socket, lambda frame: frame.get('type') == 'delivery_room_ready' and frame.get('room_id') == room)
            ordinals = [frame['ordinal'] for frame in frames if frame['room'] == room and frame['type'] == 'message']
            if ordinals != list(range(2, 206)) or ready['delivery_ordinal'] != 205:
                raise RuntimeError(f'complete forward prefix missing: {len(ordinals)} rows, barrier={ready["delivery_ordinal"]}')
            if any(frame['type'] == 'typing' and frame['room'] == room for frame in frames):
                raise RuntimeError('live data overtook the full scoped replay/barrier')
            await until(socket, lambda frame: frame.get('type') == 'typing' and frame.get('room_id') == room)
            last = next(frame for frame in reversed(frames) if frame['type'] == 'message' and frame['room'] == room)
            await socket.send(json.dumps({'type': 'delivery_ack', 'room_id': room, 'message_id': last['id'], 'delivery_ordinal': 205, 'seq': 0}))
            await cursor_reached(directory, member.actor, room, 205)
        # Established room joins still recheck permission, without another replay.
        await socket.send(json.dumps({'type': 'join_room', 'room_id': room}))
        _, repeated = await until(socket, lambda frame: frame.get('type') == 'presence' and frame.get('room_id') == room)
        if any(frame['room'] == room and frame['type'] in ('message', 'delivery_room_ready') for frame in repeated):
            raise RuntimeError('repeat join reset or repeated the established room replay')
        # Cursor-less joins seed exactly the newest 50 rows, not the full history.
        recent = owner.request('POST', '/api/rooms', {'workspace_id': workspace, 'kind': 'group', 'name': 'Owned initial room'})['id']
        seed(directory, recent, owner.actor, 55)
        owner.request('POST', f'/api/rooms/{recent}/members', {'participant_id': member.actor})
        await socket.send(json.dumps({'type': 'join_room', 'room_id': recent}))
        _, frames = await until(socket, lambda frame: frame.get('type') == 'delivery_room_ready' and frame.get('room_id') == recent)
        if [frame['ordinal'] for frame in frames if frame['room'] == recent and frame['type'] == 'message'] != list(range(6, 56)):
            raise RuntimeError('cursor-less room did not get a bounded chronological newest page')
        # Revocation while a fresh page is waiting must prevent both that page
        # and its barrier. Deactivate via canonical governance, not fixture SQL.
        # Membership removal also purges thread state through messages (0214),
        # so a messages table lock would block that transaction itself.
        revoked = owner.request('POST', '/api/rooms', {'workspace_id': workspace, 'kind': 'group', 'name': 'Owned revoked room'})['id']
        seed(directory, revoked, owner.actor, 1)
        owner.request('POST', f'/api/rooms/{revoked}/members', {'participant_id': member.actor})
        with held_messages(directory) as process:
            await acquired(process)
            await socket.send(json.dumps({'type': 'join_room', 'room_id': revoked}))
            await blocked_replay(directory)
            await asyncio.to_thread(owner.request, 'POST', f'/api/workspaces/{workspace}/members/{member.actor}/deactivate', {})
        error, frames = await until(socket, lambda frame: frame.get('type') == 'error')
        if error.get('code') != 'forbidden' or any(frame['room'] == revoked and frame['type'] in ('message', 'delivery_room_ready') for frame in frames):
            raise RuntimeError('revoked member received a waited page or scoped authority')
        if observe_delivery_cursor(directory, member.actor, revoked) is not None:
            raise RuntimeError('failed enrollment advanced a server cursor')
        # A transient query cancellation with unchanged authority withholds the
        # barrier; a later explicit join on this SAME socket must retry the room.
        owner.request('POST', f'/api/workspaces/{workspace}/members/{member.actor}/reactivate', {})
        retry_room = owner.request('POST', '/api/rooms', {'workspace_id': workspace, 'kind': 'group', 'name': 'Owned retry room'})['id']
        seed(directory, retry_room, owner.actor, 1)
        owner.request('POST', f'/api/rooms/{retry_room}/members', {'participant_id': member.actor})
        with held_messages(directory) as process:
            await acquired(process)
            await socket.send(json.dumps({'type': 'join_room', 'room_id': retry_room}))
            await blocked_replay(directory)
            cancelled = fixture_sql(directory, """SELECT pg_cancel_backend(pid) FROM pg_stat_activity
                WHERE wait_event_type='Lock' AND query ILIKE '%FROM messages%'
                AND query ILIKE '%ORDER BY delivery_ordinal DESC%';""")
            if cancelled != 't':
                raise RuntimeError('owned cancellation did not identify exactly one replay reader')
            _, failed = await until(socket, lambda frame: frame.get('type') == 'error')
            if any(frame['room'] == retry_room and frame['type'] in ('message', 'delivery_room_ready') for frame in failed):
                raise RuntimeError('cancelled query certified a partial replay')
        await socket.send(json.dumps({'type': 'join_room', 'room_id': retry_room}))
        _, retried = await until(socket, lambda frame: frame.get('type') == 'delivery_room_ready' and frame.get('room_id') == retry_room)
        if [frame['ordinal'] for frame in retried if frame['type'] == 'message' and frame['room'] == retry_room] != [1]:
            raise RuntimeError('failed enrollment was cached as complete instead of being retried')
    # Legacy no-cursor sockets retain the original JoinRoom/presence semantics.
    async with owner.socket(cursors=False) as legacy:
        await until(legacy, lambda frame: frame.get('type') == 'welcome')
        await legacy.send(json.dumps({'type': 'join_room', 'room_id': room}))
        _, frames = await until(legacy, lambda frame: frame.get('type') == 'presence' and frame.get('room_id') == room)
        if any(frame['type'] in ('delivery_ready', 'delivery_room_ready', 'message') for frame in frames):
            raise RuntimeError('legacy join unexpectedly entered cursor replay mode')
    return {'passed': ['unauthorized dynamic join exposes no page/barrier', 'persisted cursor replays 204 rows over the 200-row page boundary',
                       'real NATS live frame follows replay/scoped barrier', 'applied scoped ACK reaches real PG', 'repeat join is idempotent',
                       'cursor-less bounded newest 50/chronological seed', 'canonical deactivation during PG read denies page/barrier/cursor',
                       'transient query cancellation withholds barrier and same-socket join retries', 'legacy join compatibility'], 'environment': 'localhost/disposable', 'production_acceptance': False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pg-image', default='pgvector/pgvector:pg17')
    parser.add_argument('--redis-image', default='redis:7-alpine')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='aero-ws-room-smoke-') as name:
        directory = Path(name)
        with isolated_backend(directory, pg_image=args.pg_image, redis_image=args.redis_image) as base:
            evidence = asyncio.run(exercise(base, directory))
        print(json.dumps(evidence))


if __name__ == '__main__':
    main()
