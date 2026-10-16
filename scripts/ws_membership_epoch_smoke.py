#!/usr/bin/env python3
"""Session membership ABA regression, always on fresh owned PG/Redis/NATS.

Build current server/CLI first. Governance, live outbox/NATS, replay and ACK are
real. Only bounded missing-history fixtures and PG observations use direct SQL.
"""
import argparse
import asyncio
import json
from pathlib import Path
import secrets
import shutil
import tempfile
import uuid

from websockets.exceptions import ConnectionClosed

from im_ui_backend import isolated_backend
from im_browser_smoke import fixture_sql, ulid_uuid
from ws_room_cursor_smoke import Api, seed, until, held_messages, acquired, blocked_replay
from ws_session_cursor_smoke import initial, room_messages, ack, reached, observe, session_id


async def sync(socket):
    await socket.send(json.dumps({'type': 'ping'}))
    await until(socket, lambda frame: frame.get('type') == 'pong')


async def closed(socket):
    try:
        for _ in range(1024):
            frame = json.loads(await asyncio.wait_for(socket.recv(), 5))
            if frame.get('type') in ('delivery_ready', 'delivery_room_ready'):
                raise RuntimeError('old socket was re-certified after eligibility changed')
    except ConnectionClosed:
        return
    raise RuntimeError('old socket was not closed within bounded frames')


async def scenario(base, directory, nonce, mode, rejoin):
    owner = Api(base).register(nonce, 'owner')
    member = Api(base).register(nonce, 'member')
    workspace = owner.request('POST', '/api/workspaces', {'name': 'Owned epoch', 'slug': 'epoch-' + nonce})['id']
    invitation = owner.request('POST', f'/api/workspaces/{workspace}/invitations', {'role': 'member', 'max_uses': 1, 'expires_in_secs': 3600})
    member.request('POST', '/api/invitations/accept', {'token': invitation['token']})
    room = owner.request('POST', '/api/rooms', {'workspace_id': workspace, 'kind': 'channel', 'name': 'Epoch channel'})['id']
    owner.request('PATCH', f'/api/rooms/{room}/channel', {'is_private': False})
    member.request('POST', f'/api/rooms/{room}/join', {})
    seed(directory, room, owner.actor, 1)
    async with member.socket(session_scope=True) as socket:
        frames = await initial(socket, room)
        await socket.send(json.dumps({'type': 'join_room', 'room_id': room}))
        await until(socket, lambda frame: frame.get('type') == 'presence' and frame.get('room_id') == room)
        await ack(socket, room_messages(frames, room)[-1])
        await reached(directory, member, room, 1)
        if mode == 'membership':
            member.request('POST', f'/api/rooms/{room}/leave', {})
        else:
            owner.request('POST', f'/api/workspaces/{workspace}/members/{member.actor}/deactivate', {})
        seed(directory, room, owner.actor, 205)
        if mode == 'membership':
            member.request('POST', f'/api/rooms/{room}/join', {})
        else:
            owner.request('POST', f'/api/workspaces/{workspace}/members/{member.actor}/reactivate', {})
        # Actual send -> transactional outbox -> NATS -> old socket, not fixture delivery.
        owner.request('POST', f'/api/rooms/{room}/messages', {'blocks': [{'type': 'text', 'content': 'live after ABA ' + nonce}]})
        live, _ = await until(socket, lambda frame: frame.get('type') == 'message' and frame.get('message', {}).get('room_id') == room and frame.get('delivery_ordinal') == 207)
        # A different socket's fresh barrier must not rescue the old certificate.
        async with member.socket(session_scope=True) as other:
            other_frames = await initial(other, room)
            if [item['delivery_ordinal'] for item in room_messages(other_frames, room)] != list(range(2, 208)):
                raise RuntimeError('another socket failed to replay from unchanged server floor')
        if rejoin:
            await socket.send(json.dumps({'type': 'join_room', 'room_id': room}))
        try:
            await ack(socket, live)
            await sync(socket)
        except ConnectionClosed:
            pass
        floor = observe(directory, member, room)
        if floor != 1:
            raise RuntimeError(f'ABA BUG: {mode}, repeated_join={rejoin}: old socket advanced PG floor 1 -> {floor}, skipping 205 unseen creates')
        await closed(socket)
    async with member.socket(session_scope=True) as fresh:
        replay = room_messages(await initial(fresh, room), room)
        if [item['delivery_ordinal'] for item in replay] != list(range(2, 208)):
            raise RuntimeError('reconnect did not recover the full gap across the 200-row page boundary')
        await ack(fresh, replay[-1])
        await reached(directory, member, room, 207)
    return {'mode': mode, 'repeated_join': rejoin, 'old_floor_preserved': True,
            'old_socket_closed': True, 'other_socket_did_not_reauthorize': True,
            'replayed_ordinals': [2, 207], 'replayed_count': 206, 'new_ack_persisted': True}


async def replay_aba(base, directory):
    """Capture at replay start, not after a waited query or final barrier."""
    nonce = secrets.token_hex(5)
    owner = Api(base).register(nonce, 'read-owner')
    member = Api(base).register(nonce, 'read-member')
    async with member.socket(session_scope=True) as socket:
        await until(socket, lambda frame: frame.get('type') == 'delivery_ready')
        workspace = owner.request('POST', '/api/workspaces', {'name': 'Replay ABA', 'slug': 'replay-' + nonce})['id']
        invitation = owner.request('POST', f'/api/workspaces/{workspace}/invitations', {'role': 'member', 'max_uses': 1})
        member.request('POST', '/api/invitations/accept', {'token': invitation['token']})
        room = owner.request('POST', '/api/rooms', {'workspace_id': workspace, 'kind': 'group', 'name': 'Blocked epoch replay'})['id']
        owner.request('POST', f'/api/rooms/{room}/members', {'participant_id': member.actor})
        seed(directory, room, owner.actor, 1)
        with held_messages(directory) as process:
            await acquired(process)
            await socket.send(json.dumps({'type': 'join_room', 'room_id': room}))
            await blocked_replay(directory)
            await asyncio.to_thread(owner.request, 'POST', f'/api/workspaces/{workspace}/members/{member.actor}/deactivate', {})
            await asyncio.to_thread(owner.request, 'POST', f'/api/workspaces/{workspace}/members/{member.actor}/reactivate', {})
        frames = []
        try:
            for _ in range(1024):
                frame = json.loads(await asyncio.wait_for(socket.recv(), 5))
                frames.append(frame)
                if frame.get('type') in ('message', 'delivery_room_ready') and (frame.get('room_id') == room or frame.get('message', {}).get('room_id') == room):
                    raise RuntimeError('replay ABA: waited page or barrier leaked after revoke/restore')
        except ConnectionClosed:
            pass
        if observe(directory, member, room) is not None:
            raise RuntimeError('partial replay received durable ACK authority')
    return {'waited_replay_aba_closed_without_page_or_barrier': True}


async def retry_session_replay(base, directory):
    nonce = secrets.token_hex(5)
    owner = Api(base).register(nonce, 'retry-owner')
    member = Api(base).register(nonce, 'retry-member')
    async with member.socket(session_scope=True) as socket:
        await until(socket, lambda frame: frame.get('type') == 'delivery_ready')
        workspace = owner.request('POST', '/api/workspaces', {'name': 'Retry session replay', 'slug': 'retry-' + nonce})['id']
        invitation = owner.request('POST', f'/api/workspaces/{workspace}/invitations', {'role': 'member', 'max_uses': 1})
        member.request('POST', '/api/invitations/accept', {'token': invitation['token']})
        room = owner.request('POST', '/api/rooms', {'workspace_id': workspace, 'kind': 'group', 'name': 'Incomplete session replay'})['id']
        owner.request('POST', f'/api/rooms/{room}/members', {'participant_id': member.actor})
        seed(directory, room, owner.actor, 205)
        # Explicit bounded cursor fixture. It does not grant this socket a room
        # certificate: only its own successfully queued barrier can do that.
        fixture_sql(directory, f"""INSERT INTO session_delivery_cursors(participant_id,session_id,room_id,last_delivered_message_id,last_delivery_ordinal)
            SELECT '{ulid_uuid(member.actor)}','{ulid_uuid(session_id(member))}',room_id,id,1 FROM messages
            WHERE room_id='{ulid_uuid(room)}' AND delivery_ordinal=1;""")
        with held_messages(directory) as process:
            await acquired(process)
            await socket.send(json.dumps({'type': 'join_room', 'room_id': room}))
            await blocked_replay(directory)
            cancelled = fixture_sql(directory, """SELECT pg_cancel_backend(pid) FROM pg_stat_activity
                WHERE wait_event_type='Lock' AND query ILIKE '%FROM messages%'
                AND query ILIKE '%ORDER BY delivery_ordinal%';""")
            if cancelled != 't':
                raise RuntimeError('session cancellation did not identify exactly one owned replay query')
            _, frames = await until(socket, lambda frame: frame.get('type') == 'error')
            if any(frame['room'] == room and frame['type'] in ('message', 'delivery_room_ready') for frame in frames):
                raise RuntimeError('temporary failed session query certified an incomplete prefix')
        raw_id = fixture_sql(directory, f"SELECT id FROM messages WHERE room_id='{ulid_uuid(room)}' AND delivery_ordinal=205;")
        number = uuid.UUID(raw_id).int
        alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
        message_id = ''.join(alphabet[(number >> (5 * shift)) & 31] for shift in range(25, -1, -1))
        # A valid message/ordinal and existing PG floor still cannot replace this
        # socket's missing barrier after a temporary failure.
        await socket.send(json.dumps({'type': 'delivery_ack', 'room_id': room,
                                      'message_id': message_id, 'delivery_ordinal': 205, 'seq': 0}))
        denied, _ = await until(socket, lambda frame: frame.get('type') == 'error')
        if denied.get('code') != 'forbidden' or observe(directory, member, room) != 1:
            raise RuntimeError('failed replay acquired session ACK authority from an existing floor')
        await socket.send(json.dumps({'type': 'join_room', 'room_id': room}))
        _, replay = await until(socket, lambda frame: frame.get('type') == 'delivery_room_ready' and frame.get('room_id') == room)
        messages = [frame for frame in replay if frame['type'] == 'message' and frame['room'] == room]
        if [frame['ordinal'] for frame in messages] != list(range(2, 206)):
            raise RuntimeError('same unenrolled session socket did not completely retry failed replay')
        await socket.send(json.dumps({'type': 'delivery_ack', 'room_id': room,
                                      'message_id': messages[-1]['id'], 'delivery_ordinal': 205, 'seq': 0}))
        await reached(directory, member, room, 205)
    return {'temporary_session_replay_failure_withholds_authority_and_original_unenrolled_socket_retries': True}


async def exercise(base, directory, only_aba=False):
    passed, failures = [], []
    for mode in ('membership', 'deactivation'):
        for rejoin in (False, True):
            try:
                result = await scenario(base, directory, secrets.token_hex(5), mode, rejoin)
                passed.append(result)
                print(json.dumps(result), flush=True)
            except RuntimeError as error:
                failures.append(str(error))
                print(json.dumps({'failed': str(error)}), flush=True)
    if not only_aba and not failures:
        passed.append(await replay_aba(base, directory))
        passed.append(await retry_session_replay(base, directory))
    if failures:
        raise RuntimeError('; '.join(failures))
    return {'scenarios': passed, 'environment': 'localhost/disposable/real-PG-Redis-NATS',
            'production_acceptance': False, 'device_sync_acceptance': False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pg-image', default='pgvector/pgvector:pg17')
    parser.add_argument('--redis-image', default='redis:7-alpine')
    parser.add_argument('--evidence-dir', type=Path)
    parser.add_argument('--only-aba', action='store_true')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='aero-ws-epoch-') as name:
        directory = Path(name)
        try:
            with isolated_backend(directory, pg_image=args.pg_image, redis_image=args.redis_image) as base:
                result = asyncio.run(exercise(base, directory, args.only_aba))
            print(json.dumps(result))
        finally:
            if args.evidence_dir:
                args.evidence_dir.mkdir(parents=True, exist_ok=True)
                for filename in ('gateway.log', 'lock-errors.log'):
                    if (directory / filename).exists():
                        shutil.copyfile(directory / filename, args.evidence_dir / filename)


if __name__ == '__main__':
    main()
