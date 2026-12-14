#!/usr/bin/env python3
"""Verify current viewer counts and exact release across two owned gateways."""
import argparse
import asyncio
import contextlib
import json
from pathlib import Path
import secrets
import subprocess
import tempfile
import time
import uuid

import websockets

from im_public_live_browser import create_current_stream, hls_ingest_command, wait_for_live
from im_membership_epoch_browser import request
from im_ui_backend import isolated_backend, stop
from im_ui_controls import click_when_available, condition, initialize_cache_if_lost, query, register
from sfu_browser_smoke import create_page, wait_for, wait_for_devtools_port


async def watch_frame(socket, stream, *, leave=None, expected=True):
    request_id = str(uuid.uuid4())
    command = {'type': 'unwatch_public_live' if leave else 'watch_public_live', 'request_id': request_id, 'stream_id': stream}
    if leave:
        command['watch_id'] = leave
    await socket.send(json.dumps(command))
    for _ in range(64):
        frame = json.loads(await asyncio.wait_for(socket.recv(), timeout=8))
        if frame.get('request_id') != request_id:
            continue
        assert frame.get('stream_id') == stream
        success = 'public_live_unwatched' if leave else 'public_live_ready'
        if expected:
            assert frame['type'] == success, f'watch control returned {frame.get("code", frame["type"])}'
        else:
            assert frame['type'] in (success, 'public_live_view_error')
        if leave and frame['type'] == success:
            assert frame.get('watch_id') == leave
        return frame.get('watch_id')
    raise RuntimeError('bounded stream-watch request did not get its exact response')


async def wait_viewers(page, stream, count):
    path = f'/api/live/public-streams/{stream}/viewers'
    await wait_for(f'public viewing registry converges to {count} authenticated accounts', time.monotonic() + 18,
                   lambda: request(page, 'GET', path), lambda value: value.get('stream_id') == stream and value.get('viewers') == count)


async def exercise(owner, other, directory, gateways, ffmpeg):
    stream, ingest = await create_current_stream(owner, directory, 'rtmp')
    publisher = subprocess.Popen(hls_ingest_command(ffmpeg, ingest, 'flv'), start_new_session=True,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        await wait_for_live(owner, stream, publisher)
        await initialize_cache_if_lost(owner)
        await click_when_available(owner, '观看直播')
        await click_when_available(owner, '观看', query(f'[data-public-stream-id="{stream}"]'))
        count = query('[data-public-live-viewers]')
        await condition(owner, f'{count}?.textContent.includes("当前页面观看 1 人")', 'current Web elects one viewing connection', timeout=25)

        primary = await owner.evaluate('localStorage.getItem("aero_token")')
        second = await other.evaluate('localStorage.getItem("aero_token")')
        peer = gateways.callee.replace('http://', 'ws://', 1) + '/ws?public_live_view=1'
        async with websockets.connect(peer, additional_headers={'Authorization': 'Bearer ' + primary}) as same:
            extra = await watch_frame(same, stream)
            assert extra
            await wait_viewers(owner, stream, 1)
            async with websockets.connect(peer, additional_headers={'Authorization': 'Bearer ' + second}) as distinct:
                own = await watch_frame(distinct, stream)
                assert own
                await wait_viewers(owner, stream, 2)
                await condition(owner, f'{count}?.textContent.includes("当前页面观看 2 人")', 'current Web displays a new count from the other gateway', timeout=25)

                await click_when_available(owner, '返回直播列表')
                await condition(owner, f'!{count}', 'return releases the selected view projection')
                await wait_viewers(owner, stream, 2)
                await watch_frame(same, stream, leave=extra)
                await wait_viewers(owner, stream, 1)

                replacement = await watch_frame(same, stream)
                assert replacement and replacement != extra
                await watch_frame(same, stream, leave=extra, expected=False)
                # A sample taken just before the stale request can be cached.
                await asyncio.sleep(3.5)
                await wait_viewers(owner, stream, 2)
                await watch_frame(same, stream, leave=replacement)
                await wait_viewers(owner, stream, 1)
                await watch_frame(distinct, stream, leave=own)
        await wait_viewers(owner, stream, 0)
        assert not any(event.get('method') == 'Runtime.exceptionThrown' for event in owner.events)
        print(json.dumps({'current_solid_negotiated_public_view': True,
                          'same_actor_across_gateways_counted_once': True,
                          'independent_actor_from_peer_gateway_counted': True,
                          'closing_current_view_preserves_other_holders': True,
                          'late_unwatch_does_not_remove_replacement': True,
                          'last_explicit_release_reconciles_to_zero': True, 'production_acceptance': False}))
    finally:
        stop(publisher)


async def run(gateways, directory, chrome, ffmpeg):
    pages, processes = [], []
    try:
        for index in range(2):
            profile = directory / f'viewer-smoke-{index}'
            profile.mkdir()
            process = subprocess.Popen([chrome, '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
                '--remote-debugging-port=0', '--remote-allow-origins=*', '--no-first-run', f'--user-data-dir={profile}', 'about:blank'],
                start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            processes.append(process)
            port = await wait_for_devtools_port(profile, process, 15)
            pages.append(await create_page(port, gateways.caller + '/', 15))
        nonce = secrets.token_hex(5)
        await register(pages[0], 'ViewerOwner', nonce)
        await register(pages[1], 'DistinctViewer', nonce)
        await exercise(*pages, directory, gateways, ffmpeg)
    finally:
        for page in pages:
            with contextlib.suppress(Exception):
                await page.close()
        for process in reversed(processes):
            stop(process)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--chrome', default='/usr/bin/google-chrome')
    parser.add_argument('--ffmpeg', default='ffmpeg')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='aero-public-viewers-') as owned:
        directory = Path(owned)
        with isolated_backend(directory, direct_calls=True, live_playback=True) as gateways:
            asyncio.run(run(gateways, directory, args.chrome, args.ffmpeg))
