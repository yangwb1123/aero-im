#!/usr/bin/env python3
"""Same verified JWT, independent volatile cache regression on owned fresh services."""
import argparse
import asyncio
import contextlib
import inspect
import json
import uuid
import websockets
from websockets.exceptions import ConnectionClosed
from pathlib import Path
import secrets
import shutil
import tempfile

from im_ui_backend import isolated_backend
from im_browser_smoke import fixture_sql, ulid_uuid
from ws_room_cursor_smoke import Api, seed, until, held_messages, acquired, blocked_replay
from ws_session_cursor_smoke import initial, room_messages, ack, reached, session_id


async def reproduce(base, directory):
    api = Api(base).register(secrets.token_hex(5), 'cache')
    workspace = api.request('POST', '/api/workspaces', {'name': 'Cache repro', 'slug': 'cache-' + secrets.token_hex(5)})['id']
    room = api.request('POST', '/api/rooms', {'workspace_id': workspace, 'kind': 'group', 'name': 'Same JWT empty cache'})['id']
    seed(directory, room, api.actor, 55)
    async with api.socket(session_scope=True) as a:
        messages = room_messages(await initial(a, room), room)
        assert [f['delivery_ordinal'] for f in messages] == list(range(6, 56))
        await ack(a, messages[-1])
        await reached(directory, api, room, 55)
    # Intentionally SAME Api/access JWT/session, not a second login.
    async with api.socket(session_scope=True) as b:
        messages = room_messages(await initial(b, room), room)
        if [f['delivery_ordinal'] for f in messages] != list(range(6, 56)):
            raise RuntimeError(f'SAME JWT EMPTY CACHE BUG: A floor=55, B expected latest50, got {len(messages)}')


@contextlib.asynccontextmanager
async def cache_socket(api):
    uri = api.base.replace('http://', 'ws://', 1) + '/ws?cursors=1&cursor_scope=cache'
    keyword = 'additional_headers' if 'additional_headers' in inspect.signature(websockets.connect).parameters else 'extra_headers'
    async with websockets.connect(uri, **{keyword: {'Authorization': 'Bearer ' + api.session['access_token']}}, open_timeout=5, max_size=512 * 1024) as socket:
        yield socket


def new_cache():
    return {'operation': str(uuid.uuid4()), 'credential': secrets.token_hex(32), 'id': None}


async def bind(socket, api, cache, *, accept=True):
    welcome = json.loads(await asyncio.wait_for(socket.recv(), 5))
    scope = json.loads(await asyncio.wait_for(socket.recv(), 5))
    if welcome.get('type') != 'welcome' or 'delivery_cache_cursor_v1' not in welcome.get('capabilities', []) or scope != {'type': 'delivery_scope', 'session_id': session_id(api)}:
        raise RuntimeError('verified session/cache capability must precede negotiation')
    frame = {'type': 'delivery_cache_resume', 'cache_id': cache['id'], 'credential': cache['credential']} if cache['id'] else {'type': 'delivery_cache_register', 'operation_id': cache['operation'], 'credential': cache['credential']}
    await socket.send(json.dumps(frame))
    response = json.loads(await asyncio.wait_for(socket.recv(), 5))
    if response.get('type') != 'delivery_cache_scope' or response.get('session_id') != session_id(api) or response.get('initialization') != 'latest50_or_own_floor_not_full_sync':
        raise RuntimeError('invalid server cache scope')
    uuid.UUID(response['cache_id'])
    if cache['id'] is not None and cache['id'] != response['cache_id']:
        raise RuntimeError('same cache unexpectedly replaced on resume')
    cache['id'] = response['cache_id']
    if accept:
        await socket.send(json.dumps({'type': 'delivery_cache_accept', 'cache_id': cache['id']}))
    return response


def observe_cache(directory, api, cache, room):
    result = fixture_sql(directory, f"SELECT last_delivery_ordinal FROM cache_delivery_cursors WHERE participant_id='{ulid_uuid(api.actor)}' AND session_id='{ulid_uuid(session_id(api))}' AND cache_id='{uuid.UUID(cache['id'])}' AND room_id='{ulid_uuid(room)}';")
    return int(result) if result else None


async def cache_reached(directory, api, cache, room, ordinal):
    for _ in range(80):
        if observe_cache(directory, api, cache, room) == ordinal: return
        await asyncio.sleep(.05)
    raise RuntimeError('cache ACK did not reach its own PG projection')


async def no_authority(socket, expected='delivery_cache_rejected'):
    diagnostic = False
    try:
        for _ in range(1024):
            frame = json.loads(await asyncio.wait_for(socket.recv(), 5))
            if frame.get('type') in ('message', 'delivery_cache_scope', 'delivery_ready', 'delivery_room_ready'):
                raise RuntimeError('rejected negotiation leaked replay/barrier authority')
            if frame.get('type') == 'error':
                assert frame.get('code') == expected, 'negotiation must report fixed explicit error code'
                diagnostic = True
    except ConnectionClosed:
        assert diagnostic, 'explicit negotiation denial must be flushed before Close'
        return
    raise RuntimeError('rejected negotiation did not retire the socket')


async def exercise(base, directory):
    nonce = secrets.token_hex(5)
    api = Api(base).register(nonce, 'cache')
    workspace = api.request('POST', '/api/workspaces', {'name': 'Owned caches', 'slug': 'cache-' + secrets.token_hex(5)})['id']
    room = api.request('POST', '/api/rooms', {'workspace_id': workspace, 'kind': 'group', 'name': 'Same login independent caches'})['id']
    seed(directory, room, api.actor, 1)
    a, b = new_cache(), new_cache()
    async with cache_socket(api) as socket:
        await bind(socket, api, a)
        messages = room_messages(await initial(socket, room), room)
        assert [f['delivery_ordinal'] for f in messages] == [1]
        await ack(socket, messages[-1]); await cache_reached(directory, api, a, room, 1)
    seed(directory, room, api.actor, 205)
    async with cache_socket(api) as socket:
        await bind(socket, api, b)
        messages = room_messages(await initial(socket, room), room)
        assert [f['delivery_ordinal'] for f in messages] == list(range(157, 207)), 'B must start latest50, not A floor'
        await ack(socket, messages[-1]); await cache_reached(directory, api, b, room, 206)
    assert observe_cache(directory, api, a, room) == 1, 'B may not advance A'
    original_sid = session_id(api)
    api.session.update(api.request('POST', '/api/auth/refresh', {'refresh_token': api.session['refresh_token']}))
    assert session_id(api) == original_sid
    async with cache_socket(api) as socket:
        await bind(socket, api, a)
        messages = room_messages(await initial(socket, room), room)
        assert [f['delivery_ordinal'] for f in messages] == list(range(2, 207)), 'A must recover every page200 gap from OWN floor'
        await ack(socket, messages[-1]); await cache_reached(directory, api, a, room, 206)
        api.request('POST', f'/api/rooms/{room}/messages', {'blocks': [{'type': 'text', 'content': 'real cache outbox NATS'}]})
        live, _ = await until(socket, lambda f: f.get('type') == 'message' and f.get('message', {}).get('room_id') == room and f.get('delivery_ordinal') == 207)
        if not live.get('seq'): raise RuntimeError('real outbox/NATS message must carry live seq')
        # Client-selected cache/sid fields never replace authenticated context.
        await ack(socket, live, cache_id=b['id'], session_id='00000000000000000000000000')
        await cache_reached(directory, api, a, room, 207)
        # Another socket's barrier does NOT enroll this socket for a later room.
        dynamic = api.request('POST', '/api/rooms', {'workspace_id': workspace, 'kind': 'group', 'name': 'Cache socket-local barrier'})['id']
        seed(directory, dynamic, api.actor, 205)
        async with cache_socket(api) as other:
            await bind(other, api, a)
            other_messages = room_messages(await initial(other, dynamic), dynamic)
        await ack(socket, other_messages[-1])
        denied, _ = await until(socket, lambda f: f.get('type') == 'error')
        assert denied.get('code') == 'forbidden' and observe_cache(directory, api, a, dynamic) is None
        # Controlled existing cache floor is not a successful socket barrier.
        fixture_sql(directory, f"INSERT INTO cache_delivery_cursors(participant_id,session_id,cache_id,room_id,last_delivered_message_id,last_delivery_ordinal) SELECT '{ulid_uuid(api.actor)}','{ulid_uuid(session_id(api))}','{a['id']}',room_id,id,1 FROM messages WHERE room_id='{ulid_uuid(dynamic)}' AND delivery_ordinal=1;")
        with held_messages(directory) as process:
            await acquired(process)
            await socket.send(json.dumps({'type': 'join_room', 'room_id': dynamic}))
            await blocked_replay(directory)
            cancelled = fixture_sql(directory, "SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE wait_event_type='Lock' AND query ILIKE '%FROM messages%' AND query ILIKE '%ORDER BY delivery_ordinal%';")
            assert cancelled == 't', 'must actually cancel exactly one owned DB query'
            _, frames = await until(socket, lambda f: f.get('type') == 'error')
            assert not any(f['room'] == dynamic and f['type'] in ('message', 'delivery_room_ready') for f in frames)
        await ack(socket, other_messages[-1]); denied, _ = await until(socket, lambda f: f.get('type') == 'error')
        assert denied.get('code') == 'forbidden' and observe_cache(directory, api, a, dynamic) == 1
        await socket.send(json.dumps({'type': 'join_room', 'room_id': dynamic}))
        _, frames = await until(socket, lambda f: f.get('type') == 'delivery_room_ready' and f.get('room_id') == dynamic)
        assert [f['ordinal'] for f in frames if f['type'] == 'message' and f['room'] == dynamic] == list(range(2, 206))
        await ack(socket, other_messages[-1]); await cache_reached(directory, api, a, dynamic, 205)
    assert observe_cache(directory, api, b, room) == 206
    # Registration response lost: repeat ORIGINAL key/secret, not a new cache.
    retry = new_cache()
    async with cache_socket(api) as socket:
        original = await bind(socket, api, retry, accept=False)
        try:
            await asyncio.wait_for(socket.recv(), .15)
        except asyncio.TimeoutError: pass
        else: raise RuntimeError('pages released before cache scope application acceptance')
    retry['id'] = None
    async with cache_socket(api) as socket:
        assert (await bind(socket, api, retry))['cache_id'] == original['cache_id']
        await initial(socket, room)
    # Wrong/missing credentials, wrong session, changed registration key payload,
    # malformed protocol and premature business frames: never seed/fallback.
    login = Api(base)
    login.session = login.request('POST', '/api/auth/login', {'email': f'ws-room-cache-{nonce}@example.test', 'password': 'AeroRoomSmoke!12345'})
    assert session_id(login) != session_id(api)
    invalid = [
        (api, {'type': 'delivery_cache_resume', 'cache_id': a['id']}),
        (api, {'type': 'delivery_cache_resume', 'cache_id': a['id'], 'credential': secrets.token_hex(32)}),
        (login, {'type': 'delivery_cache_resume', 'cache_id': a['id'], 'credential': a['credential']}),
        (api, {'type': 'delivery_cache_register', 'operation_id': a['operation'], 'credential': secrets.token_hex(32)}),
        (api, {'type': 'delivery_cache_resume', 'cache_id': 'arbitrary-device-name', 'credential': a['credential']}),
        (api, {'type': 'join_room', 'room_id': room}),
    ]
    for actor, frame in invalid:
        async with cache_socket(actor) as socket:
            await socket.recv(); await socket.recv(); await socket.send(json.dumps(frame)); await no_authority(socket)
    aba = await cache_aba(api, directory, workspace)
    # The cumulative cursor quota is enforced across A/B, with no eviction.
    count = int(fixture_sql(directory, f"SELECT count(*) FROM cache_delivery_cursors WHERE participant_id='{ulid_uuid(api.actor)}' AND session_id='{ulid_uuid(session_id(api))}';"))
    fixture_sql(directory, f"WITH r AS (INSERT INTO rooms(id,kind,created_by,workspace_id) SELECT gen_random_uuid(),'group','{ulid_uuid(api.actor)}','{ulid_uuid(workspace)}' FROM generate_series(1,{512-count}) RETURNING id) INSERT INTO cache_delivery_cursors(participant_id,session_id,cache_id,room_id,last_delivered_message_id,last_delivery_ordinal) SELECT '{ulid_uuid(api.actor)}','{ulid_uuid(session_id(api))}','{a['id']}',id,gen_random_uuid(),1 FROM r;")
    async with cache_socket(api) as socket:
        await bind(socket, api, b)
        messages = room_messages(await initial(socket, dynamic), dynamic)
        await ack(socket, messages[-1])
        error, _ = await until(socket, lambda f: f.get('type') == 'error')
        assert error.get('code') == 'delivery_cache_limit' and observe_cache(directory, api, b, dynamic) is None
    count = int(fixture_sql(directory, f"SELECT count(*) FROM delivery_cache_instances WHERE participant_id='{ulid_uuid(api.actor)}' AND session_id='{ulid_uuid(session_id(api))}';"))
    fixture_sql(directory, f"INSERT INTO delivery_cache_instances(id,participant_id,session_id,registration_operation,credential_sha256) SELECT gen_random_uuid(),'{ulid_uuid(api.actor)}','{ulid_uuid(session_id(api))}',gen_random_uuid(),decode(repeat('ab',32),'hex') FROM generate_series(1,{512-count});")
    async with cache_socket(api) as socket:
        await socket.recv(); await socket.recv()
        await socket.send(json.dumps({'type': 'delivery_cache_register', 'operation_id': str(uuid.uuid4()), 'credential': secrets.token_hex(32)}))
        await no_authority(socket, 'delivery_cache_limit')
    assert observe_cache(directory, api, a, room) == 207 and observe_cache(directory, api, b, room) == 206
    # Cache mode NEVER double-writes the old projections.
    for table in ('session_delivery_cursors', 'delivery_cursors'):
        assert fixture_sql(directory, f"SELECT count(*) FROM {table} WHERE participant_id='{ulid_uuid(api.actor)}';") == '0'
    return {'checks': ['same-JWT A/B independent floors', 'B latest50 explicit seed', 'A own floor complete 205 across page200', 'refresh preserves cache', 'real outbox/NATS live ACK', 'other socket barrier not authority', 'actual cancelled query no partial prefix ACK and full original socket retry', 'unknown registration response original key replay', 'no pages before scope accepted', 'six invalid negotiations no replay/barrier/ACK/fallback', 'no old projection double writes', 'explicit registration/cumulative cursor 512 limits without eviction', 'client cache/sid fields cannot select ACK owner'], 'cache_eligibility_ABA': aba, 'environment': 'fresh real PG/Redis/NATS localhost', 'production_acceptance': False, 'device_authentication': False}


async def cache_aba(owner, directory, workspace):
    member = Api(owner.base).register(secrets.token_hex(5), 'cache-aba')
    invitation = owner.request('POST', f'/api/workspaces/{workspace}/invitations', {'role': 'member', 'max_uses': 1})
    member.request('POST', '/api/invitations/accept', {'token': invitation['token']})
    room = owner.request('POST', '/api/rooms', {'workspace_id': workspace, 'kind': 'channel', 'name': 'Cache retains 0255'})['id']
    owner.request('PATCH', f'/api/rooms/{room}/channel', {'is_private': False})
    member.request('POST', f'/api/rooms/{room}/join', {})
    seed(directory, room, owner.actor, 1)
    cache = new_cache(); floor = 1; results = []
    for mode in ('membership', 'deactivation'):
        async with cache_socket(member) as socket:
            await bind(socket, member, cache)
            frames = await initial(socket, room)
            if floor == 1:
                await ack(socket, room_messages(frames, room)[-1]); await cache_reached(directory, member, cache, room, floor)
            if mode == 'membership': member.request('POST', f'/api/rooms/{room}/leave', {})
            else: owner.request('POST', f'/api/workspaces/{workspace}/members/{member.actor}/deactivate', {})
            seed(directory, room, owner.actor, 205)
            if mode == 'membership': member.request('POST', f'/api/rooms/{room}/join', {})
            else: owner.request('POST', f'/api/workspaces/{workspace}/members/{member.actor}/reactivate', {})
            owner.request('POST', f'/api/rooms/{room}/messages', {'blocks': [{'type': 'text', 'content': 'real cache ABA live'}]})
            live, _ = await until(socket, lambda f: f.get('type') == 'message' and f.get('message', {}).get('room_id') == room and f.get('delivery_ordinal') == floor+206)
            async with cache_socket(member) as other:
                await bind(other, member, cache)
                replay = room_messages(await initial(other, room), room)
                assert [f['delivery_ordinal'] for f in replay] == list(range(floor+1, floor+207))
            try:
                await ack(socket, live)
                for _ in range(1024):
                    f = json.loads(await asyncio.wait_for(socket.recv(), 5))
                    assert f.get('type') not in ('delivery_ready', 'delivery_room_ready'), 'old cache socket recertified after ABA'
            except ConnectionClosed: pass
            else: raise RuntimeError('old cache socket did not close after stale ACK')
            assert observe_cache(directory, member, cache, room) == floor
        async with cache_socket(member) as fresh:
            await bind(fresh, member, cache)
            replay = room_messages(await initial(fresh, room), room)
            assert [f['delivery_ordinal'] for f in replay] == list(range(floor+1, floor+207))
            await ack(fresh, replay[-1]); floor += 206
            await cache_reached(directory, member, cache, room, floor)
        results.append({'mode': mode, 'old_cache_floor_preserved': True, 'other_socket_did_not_recetify': True, 'complete_replay': 206})
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pg-image', default='pgvector/pgvector:pg17')
    parser.add_argument('--redis-image', default='redis:7-alpine')
    parser.add_argument('--evidence-dir', type=Path)
    parser.add_argument('--reproduce-session-bug', action='store_true')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='aero-cache-ws-') as tmp:
        directory = Path(tmp)
        try:
            with isolated_backend(directory, pg_image=args.pg_image, redis_image=args.redis_image) as base:
                result = asyncio.run(reproduce(base, directory) if args.reproduce_session_bug else exercise(base, directory))
            print(json.dumps(result))
        finally:
            if args.evidence_dir:
                args.evidence_dir.mkdir(parents=True, exist_ok=True)
                for name in ('gateway.log', 'lock-errors.log'):
                    if (directory / name).exists():
                        shutil.copyfile(directory / name, args.evidence_dir / name)


if __name__ == '__main__':
    main()
