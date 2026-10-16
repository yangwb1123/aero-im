#!/usr/bin/env python3
"""Real, session-isolated WS cursor drill; only a fresh owned disposable backend.

Rebuild current aero-server/aero-cli first. No authentication, replay, ACK or
session revocation is mocked. SQL seeds bounded history and observes owned PG.
This is login-session isolation, not device/membership-epoch or full sync proof.
"""
import argparse
import asyncio
import base64
import json
from pathlib import Path
import secrets
import tempfile

from im_ui_backend import isolated_backend
from im_browser_smoke import fixture_sql, ulid_uuid, observe_delivery_cursor
from ws_room_cursor_smoke import Api, seed


def session_id(api):
    # Observation only: gateway authentication, not this unverified hint, binds ACKs.
    payload = api.session['access_token'].split('.')[1]
    return json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)))['sid']


async def initial(socket, room):
    frames = []
    for _ in range(1024):
        frame = json.loads(await asyncio.wait_for(socket.recv(), 8))
        frames.append(frame)
        if frame.get('type') == 'delivery_ready':
            if room not in {item['room_id'] for item in frame['rooms']}:
                raise RuntimeError('owned room is missing from initial barrier')
            return frames
    raise RuntimeError('initial replay exceeds bounded frame budget')


def room_messages(frames, room):
    return [frame for frame in frames if frame.get('type') == 'message'
            and frame.get('message', {}).get('room_id') == room]


def check_scope(frames, expected):
    welcome = frames[0]
    scopes = [frame for frame in frames if frame.get('type') == 'delivery_scope']
    if 'delivery_session_cursor_v1' not in welcome.get('capabilities', []):
        raise RuntimeError('session cursor capability missing')
    if len(scopes) != 1 or scopes[0].get('session_id') != expected or frames.index(scopes[0]) != 1:
        raise RuntimeError('authenticated session scope must precede every replay frame')


def observe(directory, api, room):
    value = fixture_sql(directory, f"""SELECT last_delivery_ordinal FROM session_delivery_cursors
        WHERE participant_id='{ulid_uuid(api.actor)}' AND session_id='{ulid_uuid(session_id(api))}'
        AND room_id='{ulid_uuid(room)}';""")
    return int(value) if value else None


async def ack(socket, frame, **extra):
    await socket.send(json.dumps({'type': 'delivery_ack', 'room_id': frame['message']['room_id'],
                                 'message_id': frame['message']['id'],
                                 'delivery_ordinal': frame['delivery_ordinal'], 'seq': 0, **extra}))


async def reached(directory, api, room, ordinal):
    for _ in range(80):
        if observe(directory, api, room) == ordinal:
            return
        await asyncio.sleep(.05)
    raise RuntimeError('session ACK did not reach its own durable PG floor')


async def exercise(base, directory):
    nonce = secrets.token_hex(5)
    first = Api(base).register(nonce, 'session')
    workspace = first.request('POST', '/api/workspaces', {'name': 'Owned session cursor', 'slug': 'ws-session-' + nonce})['id']
    room = first.request('POST', '/api/rooms', {'workspace_id': workspace, 'kind': 'group', 'name': 'Independent floors'})['id']
    seed(directory, room, first.actor, 55)
    async with first.socket(session_scope=True) as socket:
        frames = await initial(socket, room)
        messages = room_messages(frames, room)
        if [frame['delivery_ordinal'] for frame in messages] != list(range(6, 56)):
            raise RuntimeError('first session must receive the bounded newest 50 seed')
        await ack(socket, messages[-1])
        # Pong is queued only after the awaited ACK handler, not a timing sleep.
        await socket.send(json.dumps({'type': 'ping'}))
        for _ in range(100):
            if json.loads(await asyncio.wait_for(socket.recv(), 8)).get('type') == 'pong':
                break
        else:
            raise RuntimeError('ACK handler completion was not observed')
    second = Api(base)
    second.session = second.request('POST', '/api/auth/login', {
        'email': f'ws-room-session-{nonce}@example.test', 'password': 'AeroRoomSmoke!12345'})
    if second.actor != first.actor or session_id(second) == session_id(first):
        raise RuntimeError('test must use two real distinct sessions of one account')
    async with second.socket(session_scope=True) as socket:
        second_frames = await initial(socket, room)
        messages = room_messages(second_frames, room)
        # This fails on the previous gateway: the second login inherits floor 55
        # from the first, receiving zero messages instead of its own initial seed.
        if [frame['delivery_ordinal'] for frame in messages] != list(range(6, 56)):
            raise RuntimeError(f'new login inherited another session floor: expected 50 seed messages, got {len(messages)}')
        check_scope(frames, session_id(first))
        check_scope(second_frames, session_id(second))
        await reached(directory, first, room, 55)
        if observe(directory, second, room) is not None or observe_delivery_cursor(directory, first.actor, room) is not None:
            raise RuntimeError('session replay must not import legacy or another session cursor')
        # A caller-supplied sid must never select a different session's storage.
        await ack(socket, messages[-1], session_id=session_id(first))
        await reached(directory, second, room, 55)
        dynamic = first.request('POST', '/api/rooms', {'workspace_id': workspace, 'kind': 'group', 'name': 'Session scoped join'})['id']
        seed(directory, dynamic, first.actor, 55)
        async with second.socket() as legacy_socket:
            legacy_frames = await initial(legacy_socket, dynamic)
            legacy_messages = room_messages(legacy_frames, dynamic)
            await ack(legacy_socket, legacy_messages[-1])
            for _ in range(80):
                if observe_delivery_cursor(directory, second.actor, dynamic) == 55:
                    break
                await asyncio.sleep(.05)
            else:
                raise RuntimeError('owned legacy dynamic floor was not established')
        # Current membership or another connection's barrier is not this
        # session socket's ACK authority. No stored progress before its join.
        await ack(socket, legacy_messages[-1])
        for _ in range(100):
            frame = json.loads(await asyncio.wait_for(socket.recv(), 8))
            if frame.get('type') == 'error':
                if frame.get('code') != 'forbidden':
                    raise RuntimeError('premature session ACK returned an unexpected error')
                break
        else:
            raise RuntimeError('premature session ACK was not denied')
        if observe(directory, second, dynamic) is not None:
            raise RuntimeError('another socket certified this session connection')
        await socket.send(json.dumps({'type': 'join_room', 'room_id': dynamic}))
        joined = []
        for _ in range(1024):
            frame = json.loads(await asyncio.wait_for(socket.recv(), 8))
            joined.append(frame)
            if frame.get('type') == 'delivery_room_ready' and frame.get('room_id') == dynamic:
                break
        else:
            raise RuntimeError('session join did not reach its own scoped barrier')
        dynamic_messages = room_messages(joined, dynamic)
        if [frame['delivery_ordinal'] for frame in dynamic_messages] != list(range(6, 56)):
            raise RuntimeError('session dynamic replay imported the legacy floor')
        await ack(socket, dynamic_messages[-1])
        await reached(directory, second, dynamic, 55)
    seed(directory, room, first.actor, 2)
    original_sid = session_id(first)
    rotated = first.request('POST', '/api/auth/refresh', {'refresh_token': first.session['refresh_token']})
    first.session.update(rotated)
    if session_id(first) != original_sid:
        raise RuntimeError('normal token rotation must retain the same cursor session')
    async with first.socket(session_scope=True) as socket:
        frames = await initial(socket, room)
        check_scope(frames, original_sid)
        messages = room_messages(frames, room)
        if [frame['delivery_ordinal'] for frame in messages] != [56, 57]:
            raise RuntimeError('rotated session must resume its original independent floor')
        await ack(socket, messages[-1])
        await reached(directory, first, room, 57)
    if observe(directory, second, room) != 55:
        raise RuntimeError('first session ACK advanced the second session')
    # Legacy clients retain their own protocol/table, without downgrading new ones.
    async with second.socket() as socket:
        legacy_frames = await initial(socket, room)
        if any(frame.get('type') == 'delivery_scope' for frame in legacy_frames):
            raise RuntimeError('legacy connection unexpectedly changed cursor namespace')
        legacy = room_messages(legacy_frames, room)
        if len(legacy) != 50:
            raise RuntimeError('legacy cursor table must remain independent')
        await ack(socket, legacy[-1])
        for _ in range(80):
            if observe_delivery_cursor(directory, second.actor, room) == 57:
                break
            await asyncio.sleep(.05)
        else:
            raise RuntimeError('legacy ACK compatibility failed')
    first.request('DELETE', '/api/auth/sessions/' + session_id(second))
    if observe(directory, second, room) is not None or observe(directory, first, room) != 57:
        raise RuntimeError('session revocation must purge only that session cursor')
    return {'checks': ['new login does not inherit another session floor', 'scope precedes replay',
                       'ACK scope comes from authenticated socket, not caller sid',
                       'refresh retains the original floor', 'sessions advance independently',
                       'legacy participant protocol remains isolated', 'revocation purges only its own cursor',
                       'session ACK needs this connection room barrier', 'dynamic replay never imports legacy floor',
                       'dynamic session ACK reaches its own PG cursor'],
            'environment': 'localhost/disposable', 'production_acceptance': False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pg-image', default='pgvector/pgvector:pg17')
    parser.add_argument('--redis-image', default='redis:7-alpine')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='aero-ws-session-smoke-') as name:
        directory = Path(name)
        with isolated_backend(directory, pg_image=args.pg_image, redis_image=args.redis_image) as base:
            evidence = asyncio.run(exercise(base, directory))
        print(json.dumps(evidence))


if __name__ == '__main__':
    main()
